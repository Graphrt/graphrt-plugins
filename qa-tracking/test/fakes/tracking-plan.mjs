/**
 * The pretend tracking plan: the rows of the Notion database, and what a (pretend) cheap model answers for each of them.
 * The model's answers are the Expected Spec a good model would write from the row; the test checks the workflow's own logic
 * around them, not a real model.
 */
import { notionPage } from "./fake-notion.mjs";

const id = (n) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const ROW_ID = Object.fromEntries(
  ["page_view", "purchase", "add_to_cart", "sign_up", "wishlist_add", "view_promotion", "select_content", "add_payment_info", "view_item", "apply_coupon", "share", "ghost_click", "hover_menu", "hold_row", "wip_row", "passed_row", "no_snippet"].map((name, index) => [name, id(index + 1)]),
);

const gtag = (event, body = "") => `gtag('event', '${event}', {${body}});`;
const row = (fields) => ({ status: "Done", result: "", ...fields });

/** The rows. Order matters: it is the order the jobs run in. */
export function trackingPlanRows() {
  return [
    [ROW_ID.page_view, row({ component: "Beranda", trigger: "On load", event: "page_view", params: "page_title = Beranda Lab", notes: "", snippet: gtag("page_view", "page_title: 'Beranda Lab'") })],
    [ROW_ID.purchase, row({ component: "Tombol Beli", trigger: "On click", event: "purchase", params: "currency IDR, value 150000, transaction_id, items", notes: "coupon harus null. begin_checkout harus terkirim lebih dulu.", snippet: gtag("purchase", "currency: 'IDR', value: 150000") })],
    [ROW_ID.add_to_cart, row({ component: "Tombol Tambah ke keranjang", trigger: "On click", event: "add_to_cart", params: "currency IDR", notes: "cek dobel", snippet: gtag("add_to_cart", "currency: 'IDR'") })],
    [ROW_ID.sign_up, row({ component: "Tombol Daftar", trigger: "On click", event: "sign_up", params: "method = email", notes: "referral null", snippet: gtag("sign_up", "method: 'email'") })],
    [ROW_ID.wishlist_add, row({ component: "Tombol Simpan", trigger: "On click", event: "wishlist_add", params: "", notes: "", snippet: gtag("wishlist_add") })],
    [ROW_ID.view_promotion, row({ component: "Banner promo", trigger: "On element visible", event: "view_promotion", params: "promotion_name = musim-panas, index", notes: "index = urutan banner", snippet: gtag("view_promotion", "promotion_name: 'musim-panas', index: 2") })],
    [ROW_ID.select_content, row({ component: "Banner carousel", trigger: "On swipe", event: "select_content", params: "content_type = banner", notes: "", snippet: gtag("select_content", "content_type: 'banner'") })],
    [ROW_ID.add_payment_info, row({ component: "Tombol Bayar", trigger: "On click", event: "add_payment_info", params: "payment_type = ovo", notes: "", result: "Failed", testNote: "uji sebelumnya: gagal", snippet: gtag("add_payment_info", "payment_type: 'ovo'") })],
    [ROW_ID.view_item, row({ component: "Tombol Lihat detail", trigger: "On click", event: "view_item", params: "value", notes: "value harus masuk akal untuk harga produk", snippet: gtag("view_item", "value: 150000") })],
    [ROW_ID.apply_coupon, row({ component: "Tombol Pakai kupon", trigger: "On click", event: "apply_coupon", params: "coupon_code = DISKON50", notes: "", snippet: gtag("apply_coupon", "coupon_code: 'DISKON50'") })],
    [ROW_ID.share, row({ component: "Tombol Bagikan", trigger: "On click", event: "share", params: "method = wa", notes: "", snippet: "dataLayer.push({ event: 'share', method: 'wa'" })],
    [ROW_ID.ghost_click, row({ component: "Tombol Hantu", trigger: "On click", event: "ghost_click", params: "", notes: "", snippet: gtag("ghost_click") })],
    [ROW_ID.hover_menu, row({ component: "Menu", trigger: "On hover", event: "hover_menu", params: "", notes: "muncul saat kursor di atas menu", snippet: gtag("hover_menu") })],
    [ROW_ID.hold_row, row({ component: "Fitur lama", trigger: "On click", event: "old_feature", params: "", notes: "", status: "Hold", snippet: gtag("old_feature") })],
    [ROW_ID.wip_row, row({ component: "Fitur baru", trigger: "On click", event: "new_feature", params: "", notes: "", status: "In progress", snippet: gtag("new_feature") })],
    [ROW_ID.passed_row, row({ component: "Sudah lulus", trigger: "On click", event: "old_pass", params: "", notes: "", result: "Pass", snippet: gtag("old_pass") })],
    [ROW_ID.no_snippet, row({ component: "Belum ada snippet", trigger: "On click", event: "no_snippet", params: "", notes: "", snippet: "" })],
  ].map(([pageId, fields]) => notionPage(pageId, fields));
}

const P = (name, rule, value = "") => ({ name, rule, value });
/** The Expected Spec the pretend model writes for each event. `trigger: unknown` is what a model says about "On hover". */
export const SPECS = {
  page_view: { event_name: "page_view", trigger: "onLoad", page_path: "/", params: [P("page_title", "equals", "Beranda Lab")] },
  purchase: { event_name: "purchase", trigger: "onClick", element: "Beli", page_path: "/produk", order_after: "begin_checkout", params: [P("currency", "equals", "IDR"), P("value", "equals", "150000"), P("transaction_id", "present"), P("items", "array"), P("coupon", "null")] },
  add_to_cart: { event_name: "add_to_cart", trigger: "onClick", element: "Tambah ke keranjang", page_path: "/", expected_count: 1, params: [P("currency", "equals", "IDR")] },
  sign_up: { event_name: "sign_up", trigger: "onClick", element: "Daftar", page_path: "/", params: [P("method", "equals", "email"), P("referral", "null")] },
  wishlist_add: { event_name: "wishlist_add", trigger: "onClick", element: "Simpan", page_path: "/", params: [] },
  view_promotion: { event_name: "view_promotion", trigger: "onElementVisible", element: "Promo musim panas", page_path: "/", params: [P("promotion_name", "equals", "musim-panas"), P("index", "index")] },
  select_content: { event_name: "select_content", trigger: "onSwipe", element: "Banner carousel", page_path: "/", params: [P("content_type", "equals", "banner")] },
  add_payment_info: { event_name: "add_payment_info", trigger: "onClick", element: "Bayar", page_path: "/", params: [P("payment_type", "equals", "ovo")] },
  view_item: { event_name: "view_item", trigger: "onClick", element: "Lihat detail", page_path: "/", params: [P("value", "unclear", "harus masuk akal untuk harga produk")] },
  apply_coupon: { event_name: "apply_coupon", trigger: "onClick", element: "Pakai kupon", page_path: "/", params: [P("coupon_code", "equals", "DISKON50")] },
  ghost_click: { event_name: "ghost_click", trigger: "onClick", element: "Tombol Hantu", page_path: "/", params: [] },
  hover_menu: { event_name: "hover_menu", trigger: "unknown", params: [] },
};

/** What the pretend judge says about the rules the comparator could not read. */
export const JUDGE_ANSWERS = {
  view_item: (rules) => ({ results: rules.map((name) => ({ name, ok: true, why: "150000 IDR masuk akal untuk harga produk" })) }),
  apply_coupon: (rules) => ({ results: rules.map((name) => ({ name, ok: null, why: "nilai disembunyikan, tidak bisa dinilai" })) }),
};

/**
 * The pretend model: tells the Context Builder (a request with tools) from the judge (no tools) and answers for the event
 * named in the request.
 *
 * @param request - The chat-completions request body (object)
 * @returns The tool arguments or the judge's JSON (object)
 */
export function pretendModel(request) {
  const text = request.messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");
  if (request.tools?.length) {
    const event = /Event: (\S+)/.exec(text.slice(text.lastIndexOf("Component:")))?.[1];
    const spec = SPECS[event];
    if (!spec) throw new Error(`the pretend model has no spec for the event ${event}`);
    return spec;
  }
  const event = /Event: (\S+)/.exec(text)?.[1];
  const rules = [...text.matchAll(/"name":\s*"([^"]+)"/g)].map((match) => match[1]);
  return JUDGE_ANSWERS[event](rules.length ? rules : [event === "apply_coupon" ? "coupon_code" : "value"]);
}
