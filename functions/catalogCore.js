"use strict";
/**
 * 🛒 حجز طلبات الكتالوج على السيرفر (catalogSave).
 *
 * كان الكتالوج بالمتصفّح يخصم الكميات بنفسه — فقواعد الحماية كانت لازم تسمح لأي حدا يعدّل
 * أرقام الكميات من برّا. هلّق نفس المنطق بالضبط بيشتغل هون (بصلاحيات السيرفر)، والقواعد بتسكّر
 * تعديل الكميات من برّا كلياً.
 *
 * نفس القواعد اللي كانت بالكتالوج:
 *  • لون الصوف (المكتبة أو ترقيم المنتج): بينحجز حتى لو صار بالسالب — بس «خلص»/«متوقّف» بإيد
 *    الإدارة بيرجع ناقص. اللون اللي ما انجرد (ما إله رصيد) ما بينحجز.
 *  • منتج بلا ألوان إله كمية: ما بيطلع تحت الصفر.
 *  • رقم الطلب من نفس العدّاد التسلسلي، بنفس المعاملة.
 *
 * env = قاعدة البيانات: {runTx(fn), ref(col,id), newRef(col), libIds() → {رمز اللون: معرّف الوثيقة}, ts()}
 * بالسيرفر firebase-admin، وبالفحوصات نسخة المتصفّح — فالمنطق نفسه بينفحص.
 */

const S = (v, n) => String(v == null ? "" : v).slice(0, n);
const I = (v, min, max) => {
  v = Math.floor(Number(v));
  return isFinite(v) ? Math.max(min, Math.min(max, v)) : min;
};
const N = (v) => {
  v = Number(v);
  return isFinite(v) ? v : 0;
};
function bad(msg) {
  const e = new Error(msg);
  e.code = "invalid-argument";
  return e;
}
const ID = (v) => {
  const s = S(v, 80);
  if (!s || s.includes("/") || s === "." || s === "..") throw bad("id");
  return s;
};

// ── تنظيف المدخلات (اللي جاي من المتصفّح ما منثق فيه) ──
function cleanCN(a) {
  return (Array.isArray(a) ? a : []).slice(0, 400).map((c) => {
    const o = {num: I(c && c.num, 0, 1e7), qty: I(c && c.qty, 0, 999)};
    if (c && c.tag != null) o.tag = S(c.tag, 24);
    return o;
  }).filter((c) => c.num > 0 && c.qty > 0);
}
function cleanXL(XL) {
  if (!Array.isArray(XL) || !XL.length || XL.length > 80) throw bad("lines");
  return XL.map((x) => {
    const cn = cleanCN(x && x.colorNumbers);
    return {pid: ID(x && x.pid), name: S(x && x.name, 120), qty: I(x && x.qty, 0, 999), colorNumbers: cn.length ? cn : null};
  });
}
function cleanExtras(a) {
  return (Array.isArray(a) ? a : []).slice(0, 80).map((x) => {
    const cn = cleanCN(x && x.colorNumbers);
    const o = {pid: ID(x && x.pid), name: S(x && x.name, 120), price: N(x && x.price), qty: I(x && x.qty, 0, 999)};
    if (cn.length) o.colorNumbers = cn;
    if (x && x.color) o.color = S(x.color, 80);
    if (x && x.writing) o.writing = S(x.writing, 300);
    return o;
  });
}
function cleanCustomer(c) {
  c = c || {};
  return {name: S(c.name, 80), phone: S(c.phone, 20), area: S(c.area, 40), address: S(c.address, 300), notes: S(c.notes, 500)};
}
function cleanPg(pg) {
  return pg && pg.pageId ? {pageId: S(pg.pageId, 80), pageName: S(pg.pageName, 80)} : {};
}
// طلب جديد: بس الحقول اللي الكتالوج بيبعتها — الحجز ورقم الطلب ووقته من السيرفر
function cleanReq(r) {
  r = r || {};
  const extras = cleanExtras(r.extras);
  if (!extras.length) throw bad("extras");
  const o = {
    ref: S(r.ref, 12), pid: "", productName: S(r.productName, 600), items: [], extras,
    pieces: I(r.pieces, 0, 99999), customer: cleanCustomer(r.customer),
    channel: ["site", "messenger", "whatsapp"].includes(r.channel) ? r.channel : "whatsapp",
    workerId: S(r.workerId, 80), status: "new", source: r.source === "site" ? "site" : "catalog",
  };
  if (r.extraText) o.extraText = S(r.extraText, 300);
  if (r.toAdmin === true) o.toAdmin = true;
  if (r.fromWorker) o.fromWorker = S(r.fromWorker, 80);
  if (r.pageId) {
    o.pageId = S(r.pageId, 80);
    if (r.pageName != null) o.pageName = S(r.pageName, 80);
  }
  if (r.addTo && typeof r.addTo === "object") {
    o.addTo = {reqId: S(r.addTo.reqId, 80), orderId: S(r.addTo.orderId, 80), ref: S(r.addTo.ref, 12)};
  }
  return o;
}

// ── المنطق نفسه اللي كان بالكتالوج ──
// نوع المنتج: lib = ألوان المكتبة المشتركة، own = ترقيمه الخاص (أو قياسات)، plain = بلا ألوان
function kindOf(p) {
  return !p ? null : !p.hasColorNumbers ? "plain" : p.ownColorNumbers ? "own" : "lib";
}
const manualOut = (v) => v && v.status === "out" && v.outAuto !== true;
const ownDead = (ost, num) => ost[String(num)] === "out" || ost[String(num)] === "retired";
const resCount = (res) => Object.keys((res && res.own) || {}).length + Object.keys((res && res.lib) || {}).length + Object.keys((res && res.prd) || {}).length;

// حجز جديد. prods = {pid: data|null}، libs = {رمز: {id,data}|null}. upd = [مجموعة، معرّف، تغييرات]
function reserveIn(XL, prods, libs) {
  const short = []; const res = {own: {}, lib: {}, prd: {}}; const upd = [];
  // 📦 منتج بلا ألوان إله كمية
  const prdNeed = {};
  XL.forEach((x) => {
    const p = prods[x.pid];
    if (!x.colorNumbers && p && !p.hasColorNumbers) prdNeed[x.pid] = (prdNeed[x.pid] || 0) + x.qty;
  });
  Object.keys(prdNeed).forEach((id) => {
    const v = prods[id] || {}; const q = v.stockQty;
    if (typeof q !== "number" || v.hasColorNumbers) return;
    const h = Math.max(0, q); const need = prdNeed[id];
    if (h < need) {
      const x = XL.find((z) => z.pid === id);
      short.push({pid: id, prd: true, name: (x && x.name) || "", have: h});
      return;
    }
    upd.push(["operator_products", id, {stockQty: q - need}]);
    res.prd[id] = need;
  });
  // 🔢 ترقيم المنتج الخاص
  const ownIds = [...new Set(XL.filter((x) => x.colorNumbers && kindOf(prods[x.pid]) !== "lib").map((x) => x.pid))];
  ownIds.forEach((id) => {
    const v = prods[id] || {}; const qm = v.ownColorQty || {}; const ost = v.ownColorSt || {};
    const need = {}; const names = {};
    XL.filter((x) => x.pid === id && x.colorNumbers).forEach((x) => x.colorNumbers.forEach((c) => {
      need[c.num] = (need[c.num] || 0) + c.qty;
      if (!names[c.num]) names[c.num] = x.name;
    }));
    const u = {};
    Object.keys(need).forEach((num) => {
      // الإدارة علّمته «خلص» أو «متوقّف»
      if (ownDead(ost, num)) {
        short.push({pid: id, num: Number(num), name: (names[num] ? names[num] + " " : "") + "لون " + num, have: 0});
        return;
      }
      const have = qm[String(num)];
      if (have == null) return; // ما انجرد
      u["ownColorQty." + num] = (Number(have) || 0) - need[num];
      res.own[id + "|" + num] = need[num];
    });
    if (Object.keys(u).length) upd.push(["operator_products", id, u]);
  });
  // 🎨 المكتبة المشتركة
  const libNeed = {};
  XL.forEach((x) => {
    if (x.colorNumbers && kindOf(prods[x.pid]) === "lib") x.colorNumbers.forEach((c) => {
      libNeed[c.num] = (libNeed[c.num] || 0) + c.qty;
    });
  });
  Object.keys(libNeed).forEach((code) => {
    const L = libs[code]; if (!L) return;
    const v = L.data || {};
    if (v.counted !== true) return;
    if (manualOut(v)) {
      short.push({lib: Number(code), name: "لون " + code, have: 0});
      return;
    }
    upd.push(["color_library", L.id, {qty: (Number(v.qty) || 0) - libNeed[code]}]);
    res.lib[code] = libNeed[code];
  });
  return {short, res, upd};
}

// تعديل طلب محجوز: اللي انشال بيرجع للمخزون واللي انزاد بينحجز (المحجوز قبل محسوب للطلب نفسه)
function reserveDelta(XL, oldRes, prods, libs) {
  const need = {own: {}, lib: {}};
  XL.filter((x) => x.colorNumbers).forEach((x) => {
    const lib = kindOf(prods[x.pid]) === "lib";
    x.colorNumbers.forEach((c) => {
      if (lib) need.lib[c.num] = (need.lib[c.num] || 0) + c.qty;
      else need.own[x.pid + "|" + c.num] = (need.own[x.pid + "|" + c.num] || 0) + c.qty;
    });
  });
  const old = {own: {...((oldRes && oldRes.own) || {})}, lib: {...((oldRes && oldRes.lib) || {})}};
  const pids = [...new Set([...Object.keys(need.own), ...Object.keys(old.own)].map((k) => k.split("|")[0]))];
  const codes = [...new Set([...Object.keys(need.lib), ...Object.keys(old.lib)])];
  const needP = {};
  XL.forEach((x) => {
    const p = prods[x.pid];
    if (!x.colorNumbers && p && !p.hasColorNumbers) needP[x.pid] = (needP[x.pid] || 0) + x.qty;
  });
  const oldP = {...((oldRes && oldRes.prd) || {})};
  const qIds = [...new Set([...Object.keys(needP), ...Object.keys(oldP)])];
  const short = []; const res = {own: {}, lib: {}, prd: {}}; const upd = [];
  qIds.forEach((id) => {
    const v = prods[id] || {}; const q = v.stockQty; const o = Number(oldP[id]) || 0; const n = needP[id] || 0;
    if (typeof q !== "number" || v.hasColorNumbers) return; // انمسحت كميته: ما في وين نرجّع
    if (n > q + o && n > o) {
      const x = XL.find((z) => z.pid === id);
      short.push({pid: id, prd: true, name: (x && x.name) || "", have: Math.max(0, q + o)});
      return;
    }
    if (n !== o) upd.push(["operator_products", id, {stockQty: q + o - n}]);
    if (n > 0) res.prd[id] = n;
  });
  pids.forEach((pid) => {
    const v = prods[pid] || {}; const qm = v.ownColorQty || {}; const ost = v.ownColorSt || {}; const u = {};
    const keys = [...new Set([...Object.keys(need.own), ...Object.keys(old.own)].filter((k) => k.split("|")[0] === pid))];
    keys.forEach((k) => {
      const num = k.split("|")[1]; const have = qm[num];
      const o = Number(old.own[k]) || 0; const n = need.own[k] || 0;
      if (n > o && ownDead(ost, num)) {
        short.push({pid, num: Number(num), name: "لون " + num, have: o});
        return;
      }
      if (have == null) return;
      if (n !== o) u["ownColorQty." + num] = (Number(have) || 0) + o - n;
      if (n > 0) res.own[k] = n;
    });
    if (Object.keys(u).length) upd.push(["operator_products", pid, u]);
  });
  codes.forEach((code) => {
    const L = libs[code]; if (!L) return;
    const v = L.data || {};
    if (v.counted !== true) return;
    const o = Number(old.lib[code]) || 0; const n = need.lib[code] || 0;
    if (n > o && manualOut(v)) {
      short.push({lib: Number(code), name: "لون " + code, have: 0});
      return;
    }
    if (n !== o) upd.push(["color_library", L.id, {qty: (Number(v.qty) || 0) + o - n}]);
    if (n > 0) res.lib[code] = n;
  });
  return {short, res, upd};
}

// دمج الإضافة بالطلب: نفس المنتج بنفس اللون/الكتابة بيتجمّع، والألوان المرقّمة بتنجمع
function mergeExtras(base, adds) {
  const out = (base || []).map((x) => ({...x, ...(x.colorNumbers ? {colorNumbers: x.colorNumbers.map((c) => ({...c}))} : {})}));
  adds.forEach((a) => {
    const e = out.find((x) => x.pid === a.pid && !!x.colorNumbers === !!a.colorNumbers && (x.color || "") === (a.color || "") && (x.writing || "") === (a.writing || ""));
    if (!e) {
      out.push(a);
      return;
    }
    if (a.colorNumbers) {
      a.colorNumbers.forEach((c) => {
        const ec = e.colorNumbers.find((z) => z.num === c.num);
        if (ec) ec.qty += c.qty; else e.colorNumbers.push({...c});
      });
      e.colorNumbers.sort((p, q) => p.num - q.num);
    }
    e.qty += a.qty;
  });
  return out;
}
function mergeRes(a, b) {
  const o = {own: {...((a && a.own) || {})}, lib: {...((a && a.lib) || {})}, prd: {...((a && a.prd) || {})}};
  ["own", "lib", "prd"].forEach((k) => Object.keys(b[k] || {}).forEach((x) => {
    o[k][x] = (Number(o[k][x]) || 0) + b[k][x];
  }));
  return o;
}

// ── القراءة جوّا المعاملة (كل القراءات قبل أي كتابة) ──
async function readProds(tx, env, pids) {
  const prods = {};
  for (const id of pids) {
    const sn = await tx.get(env.ref("operator_products", id));
    prods[id] = sn.exists ? (sn.data() || {}) : null;
  }
  return prods;
}
async function readLibs(tx, env, codes, libIds) {
  const libs = {};
  for (const code of codes) {
    const id = libIds[String(code)];
    if (!id) {
      libs[code] = null;
      continue;
    }
    const sn = await tx.get(env.ref("color_library", id));
    libs[code] = sn.exists ? {id, data: sn.data() || {}} : null;
  }
  return libs;
}
const libCodesOf = (XL, prods) => [...new Set(XL.filter((x) => x.colorNumbers && kindOf(prods[x.pid]) === "lib")
    .flatMap((x) => x.colorNumbers.map((c) => String(c.num))))];
function apply(tx, env, upd) {
  upd.forEach(([col, id, u]) => tx.update(env.ref(col, id), u));
}
const pname = (extras) => [...new Set(extras.map((x) => x.name))].join("، ");

// 🆕 طلب جديد (أو «إضافة على طلب انسجّل» — addTo — بنفس رقم الطلب الأصلي)
async function opNew(env, data) {
  const XL = cleanXL(data.XL); const r = cleanReq(data.r);
  const libIds = XL.some((x) => x.colorNumbers) ? await env.libIds() : {};
  const ref = env.newRef("catalog_requests"); const seqRef = env.ref("operator_config", "order_seq");
  let out = null;
  await env.runTx(async (tx) => {
    out = null;
    const sq = r.addTo ? null : await tx.get(seqRef);
    const prods = await readProds(tx, env, [...new Set(XL.map((x) => x.pid))]);
    const libs = await readLibs(tx, env, libCodesOf(XL, prods), libIds);
    const R = reserveIn(XL, prods, libs);
    if (R.short.length) {
      out = {short: R.short};
      return;
    }
    apply(tx, env, R.upd);
    const doc = {...r};
    if (sq) {
      const n = ((sq.exists && Number((sq.data() || {}).n)) || 1000) + 1;
      tx.set(seqRef, {n}, {merge: true});
      doc.seq = n;
      doc.ref = String(n);
    }
    doc.reserved = resCount(R.res) > 0;
    doc.reservation = R.res;
    doc.createdAt = env.ts();
    tx.set(ref, doc);
    out = {short: [], id: ref.id, ref: doc.ref, seq: doc.seq || null, reserved: doc.reserved,
      colRes: Object.keys(R.res.own).length + Object.keys(R.res.lib).length > 0};
  });
  return out;
}

// ✏️ تعديل طلب لسّا «جديد» (ما انسجّل بوليصة)
async function opEdit(env, data) {
  const id = ID(data.id); const XL = cleanXL(data.XL); const extras = cleanExtras(data.extras);
  if (!extras.length) throw bad("extras");
  const customer = cleanCustomer(data.customer); const pg = cleanPg(data.pg);
  const libIds = await env.libIds();
  const ref = env.ref("catalog_requests", id);
  let out = null;
  await env.runTx(async (tx) => {
    out = null;
    const sn = await tx.get(ref); const v = sn.exists ? (sn.data() || {}) : null;
    const oldRes = v && v.reserved ? (v.reservation || {}) : {own: {}, lib: {}};
    const pids = [...new Set([...XL.map((x) => x.pid), ...Object.keys(oldRes.own || {}).map((k) => k.split("|")[0]), ...Object.keys(oldRes.prd || {})])];
    const prods = await readProds(tx, env, pids);
    const libs = await readLibs(tx, env, [...new Set([...libCodesOf(XL, prods), ...Object.keys(oldRes.lib || {})])], libIds);
    const R = reserveDelta(XL, oldRes, prods, libs);
    if (!v || v.status !== "new") {
      out = {short: [], moved: true};
      return;
    }
    if (R.short.length) {
      out = {short: R.short};
      return;
    }
    apply(tx, env, R.upd);
    tx.update(ref, {extras, items: [], productName: pname(extras), pieces: extras.reduce((t, x) => t + x.qty, 0),
      customer, ...pg, reservation: R.res, reserved: resCount(R.res) > 0,
      edits: (Number(v.edits) || 0) + 1, editedAt: env.ts()});
    out = {short: []};
  });
  return out;
}

// ➕ إضافة على طلب لسّا «جديد»: بتندمج فيه هو، والإضافة بتنحجز بنفس المعاملة
async function opAdd(env, data) {
  const id = ID(data.id); const XL = cleanXL(data.XL); const adds = cleanExtras(data.adds);
  if (!adds.length) throw bad("extras");
  const libIds = XL.some((x) => x.colorNumbers) ? await env.libIds() : {};
  const ref = env.ref("catalog_requests", id);
  let out = null;
  await env.runTx(async (tx) => {
    out = null;
    const sn = await tx.get(ref); const v = sn.exists ? (sn.data() || {}) : null;
    const prods = await readProds(tx, env, [...new Set(XL.map((x) => x.pid))]);
    const libs = await readLibs(tx, env, libCodesOf(XL, prods), libIds);
    const R = reserveIn(XL, prods, libs);
    if (!v || v.status !== "new") {
      out = {short: [], moved: true};
      return;
    }
    if (R.short.length) {
      out = {short: R.short};
      return;
    }
    apply(tx, env, R.upd);
    const extras = mergeExtras(v.extras || [], adds);
    const res = mergeRes(v.reserved ? v.reservation : {own: {}, lib: {}}, R.res);
    tx.update(ref, {extras, productName: pname(extras), pieces: extras.reduce((t, x) => t + (x.qty || 0), 0),
      reservation: res, reserved: resCount(res) > 0, adds: (Number(v.adds) || 0) + 1, addedAt: env.ts()});
    out = {short: []};
  });
  return out;
}

async function catalogSave(env, data) {
  data = data || {};
  if (data.op === "new") return opNew(env, data);
  if (data.op === "edit") return opEdit(env, data);
  if (data.op === "add") return opAdd(env, data);
  throw bad("op");
}

module.exports = {catalogSave, reserveIn, reserveDelta, mergeExtras, mergeRes, cleanReq, cleanXL};
