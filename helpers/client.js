const https = require('https');
const http  = require('http');
const BASE  = 'https://www.udemy.com';
const UA    = 'okhttp/4.9.2 UdemyAndroid 9.7.0(515) (phone)';

// CRITICAL: Udemy API requires literal brackets and commas in query params.
// URLSearchParams encodes [ ] @ , which breaks fields[] params completely.
// Must build query string manually without encoding these characters.
function buildQS(params) {
  return Object.entries(params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${String(v).replace(/,/g,'%2C')}`)
    .join('&')
    // Decode brackets back — Udemy needs literal fields[x]=y not fields%5Bx%5D=y
    .replace(/%5B/gi,'[').replace(/%5D/gi,']')
    // Decode @ and commas — Udemy needs @min,field1,field2 not %40min%2Cfield1
    .replace(/%40/gi,'@').replace(/%2C/gi,',');
}

class UdemyClient {
  constructor(accessToken, clientId, csrf, rawCookies) {
    this.accessToken = accessToken;
    this.clientId    = clientId || '';
    this.csrf        = csrf || '';
    this.cookieStr   = rawCookies.map(c=>`${c.name}=${c.value}`).join('; ');
  }

  _h() {
    return {
      'User-Agent':            UA,
      'Accept':                'application/json, text/plain, */*',
      'Accept-Language':       'en-US,en;q=0.9',
      'X-Requested-With':      'XMLHttpRequest',
      'X-Udemy-Authorization': `Bearer ${this.accessToken}`,
      'Authorization':         `Bearer ${this.accessToken}`,
      'X-Udemy-Bearer-Token':  this.accessToken,
      'X-Udemy-Client-Id':     this.clientId,
      'X-CSRFToken':           this.csrf,
      'Referer':               'https://www.udemy.com/',
      'Origin':                'https://www.udemy.com',
      'Cookie':                this.cookieStr,
    };
  }

  get(urlOrPath, params={}, attempt=0) {
    const qs   = Object.keys(params).length ? buildQS(params) : '';
    const full = urlOrPath.startsWith('http') ? urlOrPath : `${BASE}${urlOrPath}`;
    const url  = qs ? `${full}?${qs}` : full;
    return new Promise((resolve, reject) => {
      const req = (url.startsWith('https')?https:http).get(url,{headers:this._h()},res=>{
        if ([301,302,307,308].includes(res.statusCode)&&res.headers.location){res.resume();return resolve(this.get(res.headers.location,{},attempt));}
        let d=''; res.on('data',c=>d+=c);
        res.on('end',()=>{
          const s=res.statusCode;
          if((s===503||s===429)&&attempt<3) return setTimeout(()=>resolve(this.get(urlOrPath,params,attempt+1)),s===429?8000:3000);
          if(s===401||s===403) return reject(new Error(`${s} — Cookies expired. Re-export cookie.txt.`));
          if(s===404) return reject(new Error('404 Not Found'));
          if(s>=400)  return reject(new Error(`HTTP ${s}`));
          if(d.startsWith('<!')) return reject(new Error('Got HTML — cookies may be expired'));
          try{resolve(JSON.parse(d));}catch{reject(new Error('JSON parse: '+d.slice(0,80)));}
        });
      });
      req.on('error',reject);
      req.setTimeout(30000,()=>{req.destroy();reject(new Error('Timeout'));});
    });
  }

  async getAll(p,params={},key='results'){
    const ps=params.page_size||100; let page=1,all=[];
    while(true){
      const data=await this.get(p,{...params,page,page_size:ps});
      const r=data[key]||data.results||[];
      all=all.concat(r);
      if(!data.next||r.length<ps) break;
      page++;
    }
    return all;
  }

  getMe(){ return this.get('/api-2.0/users/me/',{'fields[user]':'id,display_name,email'}); }

  getSubscribedCourses(){
    return this.getAll('/api-2.0/users/me/subscribed-courses/',{
      'fields[course]':'id,title,url,published_title',ordering:'-last_accessed'});
  }

  getSubscriptionCourses(){
    return this.getAll('/api-2.0/users/me/subscription-course-enrollments/',{
      'fields[course]':'id,title,url,published_title'}).catch(()=>[]);
  }

  async getMyLists(){
    const data=await this.get('/api-2.0/users/me/subscribed-courses-collections/',{
      'fields[user_has_subscribed_courses_collection]':'id,title,course_count,courses',
      'fields[course]':'id,title,published_title,url',
      course_limit:1000,page_size:1000,
    }).catch(()=>({results:[]}));
    return (data.results||[]).map(col=>({
      id:col.id,title:col.title||`List ${col.id}`,
      courses_count:col.course_count??col.courses_count??(col.courses?.length??0),
      _courses:col.courses||[],type:'collection',
    }));
  }

  async getListCourses(list){
    if(list._courses?.length)
      return list._courses.map(c=>({id:c.id,title:c.title,slug:c.published_title,url:c.url}));
    const data=await this.get('/api-2.0/users/me/subscribed-courses-collections/',{
      'fields[user_has_subscribed_courses_collection]':'id,title,courses',
      'fields[course]':'id,title,url,published_title',
      course_limit:1000,page_size:1000,
    }).catch(()=>({results:[]}));
    const col=(data.results||[]).find(c=>c.id===list.id);
    return (col?.courses||[]).map(c=>({id:c.id,title:c.title,slug:c.published_title,url:c.url}));
  }

  async getCourseBySlug(slug){
    const lists=await this.getMyLists().catch(()=>[]);
    for(const l of lists){
      const cs=await this.getListCourses(l).catch(()=>[]);
      const f=cs.find(c=>c.slug===slug||(c.url||'').includes(slug));
      if(f) return f;
    }
    const all=await this.getSubscribedCourses().catch(()=>[]);
    const f=all.find(c=>c.published_title===slug||(c.url||'').includes(slug));
    if(f) return {id:f.id,title:f.title,slug:f.published_title};
    throw new Error(`Not enrolled: "${slug}"`);
  }

  getCurriculum(courseId){
    return this.getAll(`/api-2.0/courses/${courseId}/cached-subscriber-curriculum-items/`,{
      'fields[chapter]':'id,title,object_index,sort_order',
      'fields[lecture]':'id,title,object_index,supplementary_assets,asset',
      'fields[asset]':'id,asset_type,filename,file_name,course_is_drmed,media_sources,stream_urls,download_urls',
      page_size:200,
    });
  }

  getLecture(courseId, lectureId){
    return this.get(
      `/api-2.0/users/me/subscribed-courses/${courseId}/lectures/${lectureId}/`,
      {
        'fields[lecture]': 'asset,supplementary_assets,view_html',
        'fields[asset]':   '@min,download_urls,external_url,slide_urls,status,time_estimation,stream_url,stream_urls,body,filename,file_name,asset_type,course_is_drmed,media_sources,media_license_token',
      }
    );
  }
}

module.exports = { UdemyClient };
