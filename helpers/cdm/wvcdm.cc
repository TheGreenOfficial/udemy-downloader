// wvcdm — Linux Widevine CDM bridge for UDL.
//
// Loads Chrome's libwidevinecdm.so through the public CDM interface, requests
// a license challenge, loads the license, and decrypts cbcs/cenc samples.
// No content keys ever leave the CDM.
//
// Protocol (stdin/stdout): 1-byte type + 4-byte big-endian length + payload.
//   -> 'C' pssh box            <- 'C' challenge  (or 'E' error text)
//   -> 'U' license response    <- 'O' empty      (or 'E')
//   -> 'S' segment request     <- 'S' clear data (or 'E')
//   -> 'Q'                     (exit)
//
// Segment request payload (big-endian):
//   u32 crypt_blocks, u32 skip_blocks, u32 sample_count,
//   for each sample:
//     16-byte key_id, u8 iv_len, iv, u32 nsubs,
//     nsubs * (u32 clear, u32 cipher), u32 sample_size
//   then the sample bytes back to back. Reply is the decrypted samples back
//   to back (same sizes).
//
// The CDM header is Chromium's (BSD-3-Clause); the host pattern follows
// Kopuz-org/cdm-host (MIT). This file is original glue code.

#include "content_decryption_module.h"

#include <dlfcn.h>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <chrono>
#include <string>
#include <vector>
#include <utility>

using namespace cdm;

namespace {

class HeapBuffer : public Buffer {
 public:
  explicit HeapBuffer(uint32_t cap) : data_(cap), size_(0) {}
  void Destroy() override { delete this; }
  uint32_t Capacity() const override { return static_cast<uint32_t>(data_.size()); }
  uint8_t* Data() override { return data_.data(); }
  void SetSize(uint32_t size) override { size_ = size; }
  uint32_t Size() const override { return size_; }
 private:
  std::vector<uint8_t> data_;
  uint32_t size_;
};

class Host : public Host_11 {
 public:
  ContentDecryptionModule_11* cdm = nullptr;
  bool initialized = false, init_ok = false;
  std::string session_id;
  bool got_message = false;
  std::vector<uint8_t> challenge;
  bool rejected = false, keys_changed = false, resolved = false;
  std::string error;
  std::vector<std::pair<int64_t, void*>> timers;

  void fire_timers() {
    auto t = timers;
    timers.clear();
    for (auto& e : t) if (cdm) cdm->TimerExpired(e.second);
  }

  Buffer* Allocate(uint32_t capacity) override { return new HeapBuffer(capacity); }
  void SetTimer(int64_t delay_ms, void* context) override { timers.push_back({delay_ms, context}); }
  Time GetCurrentWallTime() override {
    using namespace std::chrono;
    return duration<double>(system_clock::now().time_since_epoch()).count();
  }
  void OnInitialized(bool success) override { initialized = true; init_ok = success; }
  void OnResolveKeyStatusPromise(uint32_t, KeyStatus) override { resolved = true; }
  void OnResolveNewSessionPromise(uint32_t, const char* sid, uint32_t n) override {
    session_id.assign(sid, n); resolved = true;
  }
  void OnResolvePromise(uint32_t) override { resolved = true; }
  void OnRejectPromise(uint32_t, Exception, uint32_t, const char* msg, uint32_t n) override {
    rejected = true; if (msg && n) error.assign(msg, n);
  }
  void OnSessionMessage(const char*, uint32_t, MessageType, const char* msg, uint32_t n) override {
    got_message = true;
    challenge.assign(reinterpret_cast<const uint8_t*>(msg),
                     reinterpret_cast<const uint8_t*>(msg) + n);
  }
  void OnSessionKeysChange(const char*, uint32_t, bool, const KeyInformation*, uint32_t) override {
    keys_changed = true;
  }
  void OnExpirationChange(const char*, uint32_t, Time) override {}
  void OnSessionClosed(const char*, uint32_t) override {}
  void SendPlatformChallenge(const char*, uint32_t, const char*, uint32_t) override {}
  void EnableOutputProtection(uint32_t) override {}
  void QueryOutputProtectionStatus() override {}
  void OnDeferredInitializationDone(StreamType, Status) override {}
  FileIO* CreateFileIO(FileIOClient*) override { return nullptr; }
  void RequestStorageId(uint32_t version) override { (void)version; }
  void ReportMetrics(MetricName, uint64_t) override {}
};

Host* g_host = nullptr;

void* GetHost(int version, void* /*user_data*/) {
  if (version == Host_11::kVersion) return static_cast<Host_11*>(g_host);
  fprintf(stderr, "host version requested: %d (have %d)\n", version, Host_11::kVersion);
  return nullptr;
}

uint32_t rd32(const uint8_t* p) {
  return (uint32_t(p[0]) << 24) | (uint32_t(p[1]) << 16) | (uint32_t(p[2]) << 8) | p[3];
}

void wr32(std::vector<uint8_t>& v, uint32_t x) {
  v.push_back(uint8_t(x >> 24)); v.push_back(uint8_t(x >> 16));
  v.push_back(uint8_t(x >> 8));  v.push_back(uint8_t(x));
}

bool readExact(void* dst, size_t n) {
  return fread(dst, 1, n, stdin) == n;
}

bool sendFrame(char type, const uint8_t* data, uint32_t len) {
  uint8_t h[5] = { uint8_t(type), uint8_t(len >> 24), uint8_t(len >> 16),
                   uint8_t(len >> 8), uint8_t(len) };
  if (fwrite(h, 1, 5, stdout) != 5) return false;
  if (len && fwrite(data, 1, len, stdout) != len) return false;
  return fflush(stdout) == 0;
}

bool sendError(const std::string& msg) {
  return sendFrame('E', reinterpret_cast<const uint8_t*>(msg.data()), (uint32_t)msg.size());
}

bool sendOk() { return sendFrame('O', nullptr, 0); }

}  // namespace

int main(int argc, char** argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: wvcdm <libwidevinecdm.so>\n");
    return 2;
  }

  void* lib = dlopen(argv[1], RTLD_NOW | RTLD_GLOBAL);
  if (!lib) { fprintf(stderr, "dlopen: %s\n", dlerror()); return 1; }
  auto init = (void (*)())dlsym(lib, "InitializeCdmModule_4");
  auto create = (void* (*)(int, const char*, uint32_t, GetCdmHostFunc, void*))
      dlsym(lib, "CreateCdmInstance");
  auto version = (const char* (*)())dlsym(lib, "GetCdmVersion");
  if (!init || !create) { fprintf(stderr, "missing CDM exports\n"); return 2; }

  g_host = new Host();
  init();
  const char* ks = "com.widevine.alpha";
  void* inst = create(11, ks, (uint32_t)strlen(ks), GetHost, nullptr);
  if (!inst) { fprintf(stderr, "CreateCdmInstance(11) returned null\n"); return 3; }
  g_host->cdm = static_cast<ContentDecryptionModule_11*>(inst);
  g_host->cdm->Initialize(false, false, false);
  for (int i = 0; i < 400 && !g_host->initialized; ++i) g_host->fire_timers();
  if (!g_host->initialized || !g_host->init_ok) { fprintf(stderr, "CDM init failed\n"); return 4; }

  fprintf(stderr, "READY %s\n", version ? version() : "?");
  fflush(stderr);

  std::vector<uint8_t> payload;
  for (;;) {
    uint8_t h[5];
    if (!readExact(h, 5)) break;
    const char type = char(h[0]);
    uint32_t len = rd32(h + 1);
    if (len > 512u * 1024u * 1024u) { sendError("frame too large"); break; }
    payload.resize(len);
    if (len && !readExact(payload.data(), len)) break;

    if (type == 'Q') break;

    if (type == 'C') {
      if (g_host->cdm == nullptr) { sendError("no cdm"); continue; }
      g_host->got_message = false;
      g_host->rejected = false;
      g_host->challenge.clear();
      g_host->cdm->CreateSessionAndGenerateRequest(1, SessionType::kTemporary,
                                                   InitDataType::kCenc,
                                                   payload.data(), (uint32_t)payload.size());
      for (int i = 0; i < 800 && !g_host->got_message && !g_host->rejected; ++i) g_host->fire_timers();
      if (g_host->rejected) { sendError("challenge rejected: " + g_host->error); continue; }
      if (!g_host->got_message) { sendError("no challenge generated"); continue; }
      sendFrame('C', g_host->challenge.data(), (uint32_t)g_host->challenge.size());
      continue;
    }

    if (type == 'U') {
      g_host->keys_changed = false;
      g_host->rejected = false;
      std::string sid = g_host->session_id.empty() ? "1" : g_host->session_id;
      g_host->cdm->UpdateSession(2, sid.c_str(), (uint32_t)sid.size(),
                                 payload.data(), (uint32_t)payload.size());
      for (int i = 0; i < 800 && !g_host->keys_changed && !g_host->rejected; ++i) g_host->fire_timers();
      if (g_host->rejected) { sendError("license rejected: " + g_host->error); continue; }
      if (!g_host->keys_changed) { sendError("license loaded but no keys"); continue; }
      sendOk();
      continue;
    }

    if (type == 'S') {
      if (payload.size() < 12) { sendError("short segment request"); continue; }
      const uint8_t* p = payload.data();
      const uint8_t* end = p + payload.size();
      uint32_t crypt = rd32(p); p += 4;
      uint32_t skip = rd32(p); p += 4;
      uint32_t count = rd32(p); p += 4;
      if (count > 100000) { sendError("too many samples"); continue; }

      struct Sample {
        const uint8_t* kid; uint32_t kid_len;
        const uint8_t* iv; uint32_t iv_len;
        std::vector<SubsampleEntry> subs;
        uint32_t size;
      };
      std::vector<Sample> samples;
      samples.reserve(count);
      bool bad = false;
      for (uint32_t i = 0; i < count && !bad; ++i) {
        if (end - p < 16 + 1) { bad = true; break; }
        Sample s;
        s.kid = p; s.kid_len = 16; p += 16;
        s.iv_len = *p++;
        if ((uint32_t)(end - p) < s.iv_len) { bad = true; break; }
        s.iv = p; p += s.iv_len;
        if (end - p < 4) { bad = true; break; }
        uint32_t nsubs = rd32(p); p += 4;
        if (nsubs > 100000) { bad = true; break; }
        s.subs.resize(nsubs);
        for (uint32_t j = 0; j < nsubs; ++j) {
          if (end - p < 8) { bad = true; break; }
          s.subs[j].clear_bytes = rd32(p);
          s.subs[j].cipher_bytes = rd32(p + 4);
          p += 8;
        }
        if (end - p < 4) { bad = true; break; }
        s.size = rd32(p); p += 4;
        samples.push_back(std::move(s));
      }
      size_t total = 0;
      for (auto& s : samples) total += s.size;
      if (bad || (size_t)(end - p) < total) { sendError("malformed segment request"); continue; }

      std::vector<uint8_t> out;
      out.reserve(total);
      bool failed = false;
      for (auto& s : samples) {
        const uint8_t* data = p;
        p += s.size;

        bool all_clear = true;
        for (auto& e : s.subs) if (e.cipher_bytes) { all_clear = false; break; }
        if (s.subs.empty()) all_clear = false;

        if (all_clear) {
          out.insert(out.end(), data, data + s.size);
          continue;
        }

        // Chrome's CDM rejects some single-subsample cbcs ranges with
        // status 2 even though the same bytes decrypt fine.  For cbcs the
        // encryption pattern restarts at each protected range, so decrypting
        // that range as its own buffer is byte-identical (verified against
        // 12k samples).  Do that first; fall back to the subsample entry.
        if (s.subs.size() == 1 && s.subs[0].clear_bytes > 0 &&
            s.subs[0].cipher_bytes > 0 &&
            s.subs[0].clear_bytes + s.subs[0].cipher_bytes <= s.size) {
          const uint32_t clr = s.subs[0].clear_bytes;
          const uint32_t cip = s.subs[0].cipher_bytes;

          class Block : public DecryptedBlock {
           public:
            Buffer* buf = nullptr; int64_t ts = 0;
            void SetDecryptedBuffer(Buffer* b) override { buf = b; }
            Buffer* DecryptedBuffer() override { return buf; }
            void SetTimestamp(int64_t t) override { ts = t; }
            int64_t Timestamp() const override { return ts; }
          } pblock;

          InputBuffer_2 pin;
          memset(&pin, 0, sizeof(pin));
          pin.data = data + clr;
          pin.data_size = cip;
          pin.encryption_scheme = EncryptionScheme::kCbcs;
          pin.pattern.crypt_byte_block = crypt;
          pin.pattern.skip_byte_block = skip;
          pin.key_id = s.kid;
          pin.key_id_size = s.kid_len;
          pin.iv = s.iv;
          pin.iv_size = s.iv_len;

          if (g_host->cdm->Decrypt(pin, &pblock) == Status::kSuccess &&
              pblock.DecryptedBuffer() != nullptr) {
            Buffer* pb = pblock.DecryptedBuffer();
            out.insert(out.end(), data, data + clr);
            out.insert(out.end(), pb->Data(), pb->Data() + pb->Size());
            out.insert(out.end(), data + clr + cip, data + s.size);
            pb->Destroy();
            continue;
          }
          if (pblock.DecryptedBuffer()) pblock.DecryptedBuffer()->Destroy();
          // fall through to the regular subsample path
        }

        InputBuffer_2 in;
        memset(&in, 0, sizeof(in));
        in.data = data;
        in.data_size = s.size;
        in.encryption_scheme = EncryptionScheme::kCbcs;
        in.pattern.crypt_byte_block = crypt;
        in.pattern.skip_byte_block = skip;
        in.key_id = s.kid;
        in.key_id_size = s.kid_len;
        in.iv = s.iv;
        in.iv_size = s.iv_len;
        in.subsamples = s.subs.empty() ? nullptr : s.subs.data();
        in.num_subsamples = (uint32_t)s.subs.size();

        class Block : public DecryptedBlock {
         public:
          Buffer* buf = nullptr; int64_t ts = 0;
          void SetDecryptedBuffer(Buffer* b) override { buf = b; }
          Buffer* DecryptedBuffer() override { return buf; }
          void SetTimestamp(int64_t t) override { ts = t; }
          int64_t Timestamp() const override { return ts; }
        } block;

        Status st = g_host->cdm->Decrypt(in, &block);
        if (st != Status::kSuccess || !block.DecryptedBuffer()) {
          failed = true;
          char msg[160];
          snprintf(msg, sizeof(msg),
                   "CDM decrypt failed (status %d) size=%u subs=%u crypt=%u skip=%u",
                   (int)st, s.size, (unsigned)s.subs.size(), crypt, skip);
          sendError(msg);
          break;
        }
        Buffer* b = block.DecryptedBuffer();
        out.insert(out.end(), b->Data(), b->Data() + b->Size());
        b->Destroy();
      }
      if (failed) continue;
      sendFrame('S', out.data(), (uint32_t)out.size());
      // The CDM schedules housekeeping timers during decryption; draining them
      // keeps per-segment latency low (otherwise Widevine slows down after a
      // few dozen requests).
      g_host->fire_timers();
      continue;
    }

    sendError("unknown command");
  }

  return 0;
}
