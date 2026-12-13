// إشعارات FCM — معزولة داخل try لأنّ أي استثناء في المستوى الأعلى من ملف
// service worker يُفشل التسجيل كلّه، فيبقى الجهاز بلا كاش إطلاقاً: كل فتحة
// تنزّل المستند وSDK فايربيس وapp.js من الشبكة من جديد. وهذه الأسطر تعتمد
// على شبكة خارجية (gstatic) وقت التنصيب، أي أنّ انقطاعاً لحظياً واحداً كان
// كفيلاً بتعطيل التخزين المؤقّت كلّه إلى أجل غير مسمّى.
try {
  importScripts('https://www.gstatic.com/firebasejs/10.12.0/firebase-app-compat.js');
  importScripts('https://www.gstatic.com/firebasejs/10.12.0/firebase-messaging-compat.js');

  firebase.initializeApp({
    apiKey: "AIzaSyAD1KJbggqncxkiqMWna8HaZdtjWHIvzpU",
    authDomain: "alkiswani-store.firebaseapp.com",
    projectId: "alkiswani-store",
    storageBucket: "alkiswani-store.firebasestorage.app",
    messagingSenderId: "60330492719",
    appId: "1:60330492719:web:71e36dd5327db3e54017da"
  });

  const messaging = firebase.messaging();

  messaging.onBackgroundMessage((payload) => {
    const { title, body } = payload.notification;
    self.registration.showNotification(title, {
      body,
      icon: '/icon-192.png?v2'
    });
  });
} catch (e) {
  // بلا إشعارات خلفية — لكنّ التخزين المؤقّت أدناه يعمل، وهو الأهم للسرعة.
}

const CACHE = 'alkiswani-v474';
// كاش ثابت لملفات لا تتغيّر أبداً (رابطها يحمل رقم إصدارها).
// اسمه لا يتغيّر مع رفع النسخة، فلا يُعاد تنزيل Firebase SDK في كل مرة.
const STATIC = 'alkiswani-static-1';
const FB = 'https://www.gstatic.com/firebasejs/10.12.0';

const PRECACHE_STATIC = [
  `${FB}/firebase-app-compat.js`,
  `${FB}/firebase-auth-compat.js`,
  `${FB}/firebase-firestore-compat.js`,
  `${FB}/firebase-storage-compat.js`,
  `${FB}/firebase-functions-compat.js`,
  `${FB}/firebase-messaging-compat.js`,
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(STATIC).then(cache => cache.addAll(PRECACHE_STATIC)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    // ننقل أي نسخة app.js مخزّنة إلى الكاش الدائم قبل حذف كاش النسخ القديمة.
    // كان الحذف فورياً، فيبقى الجهاز بلا أي app.js حتى ينزل الجديد — وإن
    // تعذّر التنزيل (شبكة ضعيفة) بقي التطبيق بلا شيفرة ولا مسار تعافٍ.
    const stat = await caches.open(STATIC);
    const keys = await caches.keys();
    for (const name of keys) {
      if (name === STATIC) continue;
      try {
        const c = await caches.open(name);
        for (const req of await c.keys()) {
          if (!req.url.includes('/app.js')) continue;
          const r = await c.match(req);
          if (r) await stat.put(req, r.clone());
        }
      } catch (err) {}
    }
    await Promise.all(keys.filter(k => k !== CACHE && k !== STATIC).map(k => caches.delete(k)));
    await self.clients.claim();
    // 🔄 التلفونات اللي ما بتسكّر التطبيق: بنخبّر الصفحات المفتوحة إنه في نسخة جديدة — الصفحة الجديدة
    // بتتحدّث لحالها بلحظة آمنة (بالخلفية، بلا شغل مفتوح)، والقديمة بتطلّع زرّ «تحديث».
    try { for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage({ type: 'html-updated' }); } catch (err) {}
  })());
});

// يُستدعى فقط حين عُرض المخزّن ثم وصل ردّ الشبكة مختلفاً عنه.
async function _notifyIfChanged(cached, res, req, cacheName) {
  try {
    const [a, b] = await Promise.all([cached.clone().text(), res.clone().text()]);
    if (a === b) return;
    // اختلف المستند ⇒ احذف النسخة المخزّنة كي تذهب الفتحة القادمة للشبكة
    // حتماً، ولا تعتمد على أن يتعاون app.js القديم مع الرسالة أدناه.
    try { const c = await caches.open(cacheName); await c.delete(req); } catch (e) {}
    for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage({ type: 'html-updated' });
  } catch (err) {}
}

// الملاحة: الشبكة أولاً بمهلة قصيرة، والكاش شبكة أمان.
//
// جرّبتُ stale-while-revalidate لتوفير ~ثانية على الفتحات المتكرّرة، فكانت
// النتيجة أنّ المالك بقي عالقاً على نسخة قديمة عدّة أيام: كل فتحة تعرض
// المخزّن، والتحديث ينزل للفتحة التالية التي قد لا تأتي قبل نشر تالٍ يمسح
// الكاش من جديد. تسليم النسخة الصحيحة أهمّ من ثانية واحدة.
//
// المهلة 1500ms: على شبكة معقولة يصل المستند في ~300–600ms فيُعرض الجديد
// دائماً؛ وعلى شبكة سيّئة يُعرض المخزّن بعد ثانية ونصف بدل الانتظار الطويل.
function navigationStrategy(req, cacheName, timeoutMs) {
  return caches.match(req).then(cached => {
    // no-cache يجبر التحقّق من الخادم: GitHub Pages يضع max-age على الـHTML،
    // فبدونه قد يردّ كاش المتصفّح نسخةً قديمة ولا تصل التحديثات أصلاً.
    const networkFetch = fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }).then(res => {
      if(res && res.status === 200) {
        const clone = res.clone();
        caches.open(cacheName).then(c => c.put(req, clone));
      }
      return res;
    });
    if(!cached) return networkFetch; // أول زيارة: لازم النت
    const timer = new Promise(resolve => setTimeout(() => resolve(null), timeoutMs));
    return Promise.race([networkFetch.catch(() => null), timer]).then(res => {
      if (res) return res;
      // انتهت المهلة أو سقطت الشبكة: اعرض المخزّن، وإن جاء الرد لاحقاً
      // مختلفاً فاحذف المخزّن ونبّه الصفحة.
      networkFetch.then(r => { if (r && r.status === 200) _notifyIfChanged(cached, r, req, cacheName); }).catch(() => {});
      return cached;
    });
  });
}

self.addEventListener('fetch', e => {
  const url = e.request.url;

  // app.js?vNNN: الرابط يحمل رقم النسخة، فمحتواه ثابت لهذا الرابط ⇒ cache-first.
  // كان network-first بمهلة 2.5 ثانية: كل فتحة تنتظر الشبكة لملف ~1MB بلا داعٍ.
  if(url.endsWith('/app.js') || url.includes('/app.js?')) {
    e.respondWith((async () => {
      const hit = await caches.match(e.request);
      if (hit) return hit;
      try {
        const res = await fetch(e.request);
        // نتحقّق أنّ الرد شيفرة فعلاً: أثناء النشر قد يردّ المضيف صفحة خطأ
        // بترويسة HTML وحالة 200. وبما أنّ القراءة cache-first، تخزينها
        // يُعطِّل التطبيق بشكل دائم ولا يُصلحه إلا مسح بيانات الموقع يدوياً.
        const ct = (res && res.headers && res.headers.get('content-type')) || '';
        const isJs = /javascript|ecmascript/i.test(ct);
        if (res && res.status === 200 && isJs) {
          // يُخزَّن في الكاش الدائم لا كاش النسخة، فلا يمحوه رفع النسخة التالي
          const c = await caches.open(STATIC);
          await c.put(e.request, res.clone());
          // لا نحذف النسخ الأقدم إلا بعد نجاح تخزين الجديدة
          for (const k of await c.keys())
            if (k.url.includes('/app.js') && k.url !== e.request.url) await c.delete(k);
        }
        return res;
      } catch (err) {
        // سقطت الشبكة ولا نسخة لهذا الرابط: أعِد أي app.js مخزّنة.
        // شيفرة أقدم بقليل خير من تطبيق ميت.
        for (const name of await caches.keys()) {
          const c = await caches.open(name);
          const prev = (await c.keys()).find(k => k.url.includes('/app.js'));
          if (prev) return c.match(prev);
        }
        throw err;
      }
    })());
    return;
  }

  // Firebase SDK (gstatic): cache-first في الكاش الثابت — لا يُعاد تنزيله مع رفع النسخة
  if(url.includes('gstatic.com/firebasejs/')) {
    e.respondWith(
      caches.match(e.request).then(cached => cached || fetch(e.request).then(res => {
        if(res && res.status === 200)
          caches.open(STATIC).then(c => c.put(e.request, res.clone()));
        return res;
      }))
    );
    return;
  }

  // Firestore/FCM API calls: never cache
  if(url.includes('firestore.googleapis.com') ||
     url.includes('fcm.googleapis.com') ||
     url.includes('firebase.googleapis.com') ||
     url.includes('identitytoolkit') ||
     url.includes('securetoken')) {
    return;
  }

  // كتالوج الزباين (colors.html و /c/…): دايماً من الشبكة — نسخة قديمة مخزّنة كانت تبعت
  // تأكيد الزبون على رقم غلط. منخلّي المتصفّح يجيبها عادي بلا كاش التطبيق.
  try{const u=new URL(url);if(u.origin===self.location.origin&&(u.pathname==='/colors.html'||u.pathname.startsWith('/c/')))return;}catch(_){}
  // الصوت (رسالة الشكر): المتصفّح بيطلبه بأجزاء (Range) — منخلّيه يجيبه مباشرة بلا كاش التطبيق
  if(e.request.destination === 'audio' || /\.mp3(\?|$)/.test(url)) return;
  // HTML (navigation): الشبكة أولاً بمهلة قصيرة — التحديث يصل من أول فتحة.
  if(e.request.mode === 'navigate' || e.request.destination === 'document') {
    e.respondWith(navigationStrategy(e.request, CACHE, 1500));
    return;
  }

  // صور الموقع الثابتة (الشعار والأيقونات): روابطها تحمل رقم نسخة أو لا تتغيّر
  // إطلاقاً ⇒ cache-first في الكاش الدائم. لولا ذلك لأُعيد تنزيل شعار شاشة
  // التحميل (~50KB) في كل فتحة قبل أن يرى المالك أي شيء.
  if(/\/(loading-logo|icon-\d+)\.(jpg|png)(\?|$)/.test(url)) {
    e.respondWith(
      caches.match(e.request).then(cached => cached || fetch(e.request).then(res => {
        if(res && res.status === 200)
          caches.open(STATIC).then(c => c.put(e.request, res.clone()));
        return res;
      }))
    );
    return;
  }

  // Other static assets: network-first, cache fallback
  e.respondWith(
    fetch(e.request).then(res => {
      if(res && res.status === 200) {
        const clone = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, clone));
      }
      return res;
    }).catch(() => caches.match(e.request))
  );
});
