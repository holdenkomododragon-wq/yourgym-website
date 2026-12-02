const CACHE_NAME = 'yourgym-app-shell-20261202-mobile-v104-1-8-25-30';
const APP_FILES = [
  './index.html','./home.html','./scan.html','./scan-history.html','./workouts.html','./saved-workouts.html',
  './equipment.html','./equipment-detail.html','./profile.html','./install.html','./settings.html',
  './login.html','./signup.html','./forgot-password.html','./reset-password.html','./auth-callback.html','./offline.html',
  './privacy.html','./terms.html','./manifest.webmanifest','./setup.html',
  './css/style.css',
  './js/app.js','./js/data.js','./js/scanner-config.js','./js/draft-store.js','./js/soft-nav.js','./js/auth.js','./js/supabase-config.js','./js/supabase-auth.js','./js/sheet-database.js','./js/supabase-vision-database.js','./js/siglip2-vision.js','./js/reset-password.js','./js/auth-callback.js',
  './js/equipment.js','./js/workout-core.js','./js/workouts.js','./js/workout-ai.js','./js/saved-workouts.js','./js/model-network.js',
  './js/gemma-image-search.js','./js/ollama-vision.js','./js/scanner-core.js','./js/scanner-learning.js','./js/scanner-benchmark.js','./js/scanner-quality.js','./js/gym-equipment.js','./js/scanner-photo-store.js','./js/scanner-photo-tools.js','./js/settings-tools.js','./js/scanner.js',
  './js/profile.js','./js/home.js','./js/scan-history.js',
  './assets/sql/database-v2/01_yourgym_shared_photo_database.sql','./assets/sql/database-v2/02_equipment_catalog_seed.sql','./assets/sql/03_equipment_catalog_repair.sql','./assets/icons/yourgym-192.svg','./assets/icons/yourgym-512.svg','./assets/icons/yourgym-192.png','./assets/icons/yourgym-512.png',
  './assets/equipment/dumbbells-1.jpg','./assets/equipment/dumbbells-2.jpg','./assets/equipment/mini-stepper.png','./assets/equipment/reference-manifest.json','./assets/equipment/reference-audit-1.8.25.14.json',
  './assets/exercises/legs.svg','./assets/exercises/chest.svg','./assets/exercises/back.svg','./assets/exercises/shoulders.svg','./assets/exercises/arms.svg',
  './assets/exercises/biceps.svg','./assets/exercises/triceps.svg','./assets/exercises/abs.svg','./assets/exercises/glutes.svg','./assets/exercises/full-body.svg'
];
self.addEventListener('install',event=>{event.waitUntil(caches.open(CACHE_NAME).then(cache=>cache.addAll(APP_FILES.map(path=>new URL(path,self.registration.scope).href))));self.skipWaiting();});
self.addEventListener('activate',event=>{event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(key=>(key.startsWith('yourgym-app-shell-')||key.startsWith('yourgym-mobile-pwa-'))&&key!==CACHE_NAME).map(key=>caches.delete(key)))));self.clients.claim();});
self.addEventListener('fetch',event=>{
  const request=event.request;const url=new URL(request.url);
  if(request.method!=='GET'||url.origin!==self.location.origin)return;
  if(request.mode==='navigate'){
    event.respondWith(fetch(request).then(async response=>{if(response.ok){try{await(await caches.open(CACHE_NAME)).put(request,response.clone());}catch{}}return response;}).catch(async()=>await caches.match(request)||await caches.match(new URL('./offline.html',self.registration.scope).href)));
    return;
  }
  event.respondWith(caches.match(request).then(cached=>cached||fetch(request).then(async response=>{if(response.ok){try{await(await caches.open(CACHE_NAME)).put(request,response.clone());}catch{}}return response;})));
});
