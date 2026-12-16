/**
 * A pretend shop with a pretend Google Analytics 4, for the workflow's end-to-end test. Nothing leaves the machine.
 *
 * The site (127.0.0.1) holds one page, served at `/` and `/produk`, whose scripts send GA4 `/g/collect` calls to a second
 * origin (127.0.0.2, the "analytics" host). Each behaviour is what one row of the tracking plan is about, so every verdict
 * has a row that earns it:
 *   page_view           on load                                  (Pass)
 *   begin_checkout, purchase   click "Beli"                      (purchase has no coupon, one item)
 *   add_to_cart         click "Tambah ke keranjang": sent TWICE  (Failed: double fire)
 *   sign_up             click "Daftar": ep.method=email, no referral
 *   (nothing)           click "Simpan"                           (Not implemented)
 *   view_promotion      the promo banner far below the fold scrolls into view
 *   select_content      a leftward swipe on the "Banner carousel"
 *   add_payment_info    click "Bayar": ep.payment_type=gopay
 *   view_item           click "Lihat detail": epn.value=150000
 *   apply_coupon        click "Pakai kupon": ep.coupon_code=DISKON50 (the plugin masks it)
 */
import http from "node:http";

const html = (analyticsOrigin) => `<!doctype html><html lang="id"><head><title>Toko Lab</title>
<style>body{margin:0;font-family:sans-serif}button{margin:4px}#spacer{height:2400px}#carousel{width:320px;height:90px;background:#cde;touch-action:none;user-select:none}</style></head><body>
<h1>Beranda Lab</h1>
<button onclick="beli()">Beli</button>
<button onclick="tambah()">Tambah ke keranjang</button>
<button onclick="daftar()">Daftar</button>
<button>Simpan</button>
<button onclick="bayar()">Bayar</button>
<button onclick="detail()">Lihat detail</button>
<button onclick="kupon()">Pakai kupon</button>
<div id="spacer">ruang kosong</div>
<section aria-label="Promo musim panas"><h2>Promo musim panas</h2></section>
<div id="carousel" aria-label="Banner carousel">Geser aku</div>
<script>
  const GA = ${JSON.stringify(analyticsOrigin)} + "/g/collect";
  const common = "v=2&tid=G-LAB12345&cid=1234.5678&sid=99&dl=" + encodeURIComponent(location.origin + location.pathname);
  const send = (body) => fetch(GA + "?" + common, { method: "POST", mode: "no-cors", body });
  navigator.sendBeacon(GA + "?" + common + "&en=page_view&ep.page_title=Beranda%20Lab", "");
  window.beli = () => { send("en=begin_checkout&ep.currency=IDR"); setTimeout(() => send("en=purchase&ep.currency=IDR&epn.value=150000&ep.transaction_id=T-1&pr1=id1~nmKemeja"), 100); };
  window.tambah = () => { send("en=add_to_cart&ep.currency=IDR"); setTimeout(() => send("en=add_to_cart&ep.currency=IDR"), 100); };
  window.daftar = () => send("en=sign_up&ep.method=email");
  window.bayar = () => send("en=add_payment_info&ep.payment_type=gopay");
  window.detail = () => send("en=view_item&epn.value=150000");
  window.kupon = () => send("en=apply_coupon&ep.coupon_code=DISKON50");
  new IntersectionObserver((entries, observer) => { if (entries.some((entry) => entry.isIntersecting)) { send("en=view_promotion&ep.promotion_name=musim-panas&epn.index=2"); observer.disconnect(); } }, { threshold: 0.6 }).observe(document.querySelector("section"));
  let startX = null;
  document.getElementById("carousel").addEventListener("pointerdown", (event) => { startX = event.clientX; });
  window.addEventListener("pointerup", (event) => { if (startX !== null && event.clientX - startX <= -100) send("en=select_content&ep.content_type=banner"); startX = null; });
</script></body></html>`;

const listen = (server, host) => new Promise((resolve) => server.listen(0, host, resolve));

/**
 * Starts the shop (127.0.0.1) and its pretend analytics endpoint (127.0.0.2).
 *
 * @returns `{origin, analyticsHost, collects, hits, close()}`; `collects` has every `/g/collect` call the endpoint received (Promise<object>)
 */
export async function startLabSite() {
  const collects = [];
  const hits = [];
  const analytics = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      collects.push({ search: new URL(request.url, "http://local").search, body });
      response.writeHead(204, { "access-control-allow-origin": "*" });
      response.end();
    });
  });
  await listen(analytics, "127.0.0.2");
  const analyticsOrigin = `http://127.0.0.2:${analytics.address().port}`;
  const site = http.createServer((request, response) => {
    hits.push(`${request.method} ${request.url}`);
    const path = new URL(request.url, "http://local").pathname;
    if (path === "/" || path === "/produk") {
      response.writeHead(200, { "content-type": "text/html" });
      return response.end(html(analyticsOrigin));
    }
    response.writeHead(404, { "content-type": "text/plain" });
    return response.end("not found");
  });
  await listen(site, "127.0.0.1");
  return {
    origin: `http://127.0.0.1:${site.address().port}`,
    analyticsHost: "127.0.0.2",
    collects,
    hits,
    close: () => Promise.all([new Promise((resolve) => site.close(resolve)), new Promise((resolve) => analytics.close(resolve))]),
  };
}
