# Spec: plugin `browser-automation`

Status dokumen: **P0 sampai P5 sudah diimplementasikan** (P0: #235; P1: lihat [catatan implementasi P1](#catatan-implementasi-p1); P2: lihat [catatan implementasi P2](#catatan-implementasi-p2); P3: lihat [catatan implementasi P3](#catatan-implementasi-p3); P4 ada di repo `graphrt-builder-desktop`; P5: lihat [catatan implementasi P5](#catatan-implementasi-p5)). Plugin tetap `experimental` dan belum didaftarkan ke katalog publik. Dokumen ini awalnya proposal yang diminta
[CONTRIBUTING.md](../../CONTRIBUTING.md#open-an-issue-first-for-large-plugins) untuk plugin besar dengan browser dan
ToS risk; setelah owner setuju, jadikan issue tracking per fase.

## Daftar isi
1. [Ringkasan](#1-ringkasan)
2. [Keputusan: plugin baru, `web-browser` tidak diubah](#2-keputusan-plugin-baru-web-browser-tidak-diubah)
3. [Primitif operasi](#3-primitif-operasi)
4. [Sesi dan login](#4-sesi-dan-login)
5. [Recorder](#5-recorder)
6. [Pengaman](#6-pengaman)
7. [Status, ToS risk, dan peringatan README](#7-status-tos-risk-dan-peringatan-readme)
8. [Rencana tes](#8-rencana-tes)
9. [Fase implementasi dan estimasi](#9-fase-implementasi-dan-estimasi)
10. [Pertanyaan terbuka untuk owner](#10-pertanyaan-terbuka-untuk-owner)

## 1. Ringkasan

Owner mau otomasi situs berbasis browser (contoh: dashboard tugas yang butuh login) dan fitur **rekam klik** yang
menghasilkan workflow siap edit. Hari ini belum ada plugin yang bisa:

- [`web-browser`](../../web-browser/README.md) (stable, `tos_risk: low`) sengaja read-only: tanpa klik, ketik, login,
  cookie; tiap panggilan dapat browser context baru.
- [`computer-control`](../../computer-control/README.md) (experimental, `tos_risk: medium`) cuma jalan di macOS dan
  mengendalikan app desktop lewat Accessibility, bukan DOM.

Usulan: plugin baru **`browser-automation`** (Playwright + Chromium, Node >= 20) yang bisa membuka halaman, klik,
ketik, dan seterusnya di **domain yang di-allowlist**, memakai **profil login tersimpan** per nama, plus **recorder**
headed yang mengubah aksi user jadi workflow YAML Graphrt. Status awal `experimental`, `tos_risk: medium`.

Prinsip desain, berurutan dari yang paling penting:

1. Default-nya tertutup: tanpa allowlist domain, semua operasi ditolak.
2. Tidak ada operasi yang menjalankan JavaScript bebas atau menerima path file/URL tak terbatas.
3. Nilai ketik, password, dan cookie tidak pernah masuk YAML, log, atau hasil tool.
4. Aksi yang mengubah state situs (klik, ketik, tekan tombol) dari agent tool butuh opt-in eksplisit.
5. Tidak ada fitur untuk menyamarkan bot (lihat [6.5](#65-yang-sengaja-tidak-dibuat-anti-evasion)).

## 2. Keputusan: plugin baru, `web-browser` tidak diubah

**Keputusan: buat plugin terpisah `browser-automation`. `web-browser` tetap read-only dan tidak menerima operasi
tulis, bahkan di balik flag.**

Alasan:

- **Kontrak `web-browser` adalah janji keamanan.** READMEnya menyebut "Tools can't run JavaScript, click, type, set
  headers or cookies". Orang memasang dan menyetujui plugin itu (`tos_risk: low`, stable) dengan janji tersebut, dan
  `graphrt plugin install` hanya meminta persetujuan ulang kalau *permissions* di manifest bertambah. Kalau klik dan
  login ditambahkan ke plugin yang sama, janji itu bisa berubah lewat update versi tanpa user sadar. Memisah plugin
  membuat perubahan risiko terlihat di nama, status, dan persetujuan install.
- **Model ancaman berbeda.** `web-browser` melindungi dari *halaman jahat* (SSRF, WebRTC, WebSocket). Plugin baru
  harus melindungi juga dari *agent yang dibujuk* (prompt injection dari isi halaman lalu klik "Hapus", "Kirim",
  "Bayar") dan dari *kebocoran kredensial*. Dua model itu tidak cocok dalam satu manifest, satu tabel agent policy,
  dan satu rating ToS.
- **Siklus rilis dan status berbeda.** `web-browser` stable, `browser-automation` mulai experimental. Dipisah, bug
  atau penolakan review di plugin baru tidak menahan plugin yang sudah stable.
- **Konvensi repo.** Satu direktori top-level = satu plugin yang dipasang sendiri
  ([CONTRIBUTING](../../CONTRIBUTING.md#before-you-start)); `web-browser/README.md` sendiri menulis bahwa klik/ketik
  "could be added later as node-only operations or behind an explicit opt-in". Kita memilih opsi ketiga: plugin lain.
- **`computer-control` bukan pengganti.** macOS saja, `read_ui` dari Accessibility tree, dan tidak ada profil/sesi
  web. Pola yang bagus dari sana (allowlist wajib, `TOOL_ALLOW_INPUT`, ref + fingerprint, log tanpa teks ketikan)
  kita pakai ulang di sini.

### Hubungan dengan `web-browser`

| Hal | `web-browser` | `browser-automation` |
|-----|---------------|----------------------|
| Tujuan | Baca halaman publik | Berinteraksi dengan situs yang user tentukan |
| Aksi tulis | Tidak ada | click, type, press, select (tool butuh opt-in) |
| Login/cookie | Tidak ada, context baru tiap panggilan | Profil bernama, state terenkripsi |
| Domain | Semua host publik | Hanya allowlist (wajib) |
| Host internal/privat | Selalu ditolak | Selalu ditolak (sama, lihat [Q3](#10-pertanyaan-terbuka-untuk-owner)) |
| robots.txt | Default dihormati | Lihat [6.2](#62-domain-dan-jaringan) |
| Kapan dipakai | Riset, baca artikel, ambil teks | Dashboard login, form, alur multi-langkah |

Aturan untuk user dan agent (masuk README kedua plugin): **kalau cukup membaca halaman publik, pakai
`web-browser`.** Plugin baru tidak menduplikasi `fetch_page` dan `get_links`.

### Kode yang dipakai ulang

`web-browser/lib/` sudah punya lapisan jaringan yang teruji: `address-policy.mjs`, `egress-proxy.mjs`,
`request-guard.mjs`, `url-policy.mjs`, `page-hardening.mjs`, `live-view.mjs`, `slot-limiter.mjs`. Mekanisme repo
untuk kode yang dibagi sebagian plugin adalah `shared/optional/` + `shared/optional/plugins.json` (disalin oleh
`npm run sync`, dites sama). Rencana: **fase P0** memindahkan file-file itu ke `shared/optional/` supaya kedua plugin
memakai satu sumber. Akibatnya `web-browser` perlu bump versi (CONTRIBUTING: "A change to a `lib/` file changes every
plugin that carries it"), tapi perilakunya tidak boleh berubah; test suite `web-browser` yang ada jadi bukti. Kalau
owner tidak mau menyentuh `web-browser`, alternatifnya menyalin file sekali (duplikasi, risiko drift) dan itu lebih
buruk untuk kode keamanan.

`page-hardening.mjs` perlu satu varian: `web-browser` menghapus WebSocket dari halaman, tapi dashboard modern sering
memakainya. Di plugin baru, `wss://` ke host allowlist boleh (tunnel TLS lewat egress proxy yang memeriksa host);
`ws://` polos tetap dipotong; WebRTC tetap dimatikan.

## 3. Primitif operasi

Prefix node `browser-automation.<op>`; tiap op juga tool `browser-automation/<op>` kecuali yang ditandai *node only*.
Param bernama `type`, `title`, `timeout`, `data` tidak dipakai karena dicadangkan graphrt
(`shared/lib/reserved-node-keys.mjs`); timeout memakai `timeout_seconds` seperti `web-browser`.

### 3.1 Model sesi

Node workflow adalah panggilan terpisah, tapi alur login butuh halaman yang sama dari satu langkah ke langkah
berikutnya. Jadi plugin menyimpan **sesi** di memori prosesnya:

- `open` membuat sesi (satu browser context + satu halaman) dan mengembalikan `session` (id acak, tidak bisa ditebak).
  Langkah berikutnya meneruskan `session: "{{#open.data.session#}}"`.
- Sesi mati karena: `close`, idle (`BROWSER_AUTOMATION_SESSION_IDLE_SECONDS`, default 120), batas durasi total
  ([6.4](#64-batas)), run dibatalkan, atau plugin berhenti. Memakai sesi yang sudah mati menghasilkan `session_lost`
  (retryable di tingkat workflow: ulang dari `open`). Plugin **tidak** mencoba memulihkan sesi diam-diam.
- Maksimal `BROWSER_AUTOMATION_MAX_SESSIONS` sesi hidup (default 2, maks 4).
- Satu sesi menjalankan satu aksi pada satu waktu (antrean per sesi).

### 3.2 Daftar operasi

| Op | Tool | Fungsi |
|----|------|--------|
| `open` | ya | Buka sesi, navigasi ke `url` (host harus di allowlist), opsional `profile` untuk memakai login tersimpan |
| `snapshot` | ya | Baca halaman sebagai teks terstruktur: elemen interaktif dengan `ref`, role, nama, nilai (bukan nilai field sensitif), status enabled/checked. Ini "mata" agent, mirip `read_ui` di computer-control |
| `click` | ya (opt-in) | Klik satu elemen |
| `type` | ya (opt-in) | Isi teks ke satu field (`text`, opsional `clear_first`, `submit`) |
| `press` | ya (opt-in) | Tekan tombol/kombinasi (`Enter`, `Tab`, `Escape`, `Control+A`) ke elemen atau halaman |
| `select` | ya (opt-in) | Pilih opsi `<select>` (`option` berdasar label atau value), centang/lepas checkbox dan radio (`checked`) |
| `wait_for` | ya | Tunggu kondisi, lihat 3.5 |
| `extract` | ya | Baca nilai dengan `fields` (CSS atau target role/text); sama gaya dengan `web-browser.extract` |
| `screenshot` | ya | PNG viewport atau elemen ke `BROWSER_AUTOMATION_SCREENSHOT_DIR`, mengembalikan path |
| `close` | ya | Tutup sesi; opsional `save_profile: true` untuk menyimpan cookie kembali ke profil |
| `login` | **node only** | Buka browser headed untuk login manual ([4.2](#42-login-manual-sekali)) |
| `session_status` | ya | Apakah profil ada, kapan terakhir dipakai, apakah masih terlihat login (heuristik) |
| `logout` | **node only** | Hapus state profil (cookie terenkripsi) |
| `record_start`, `record_status`, `record_stop` | **node only** | Recorder ([5](#5-recorder)) |

`evaluate` (menjalankan JavaScript bebas di halaman) **tidak ada.** Alasan: itu membuka semua pintu yang
`web-browser` tutup (baca cookie/storage, panggil API internal situs dengan sesi login user, kirim data keluar) dan
membuat allowlist dan log aksi tidak berarti. Semua kebutuhan nyata yang terpikir sudah punya primitif:
membaca nilai = `extract`, menunggu = `wait_for`, mengisi = `type`/`select`. Kalau suatu situs butuh sesuatu yang
tidak bisa lewat primitif, tambahkan primitif baru lewat review, bukan `evaluate`. Alasan kuat untuk membukanya
belum ditemukan; kalau muncul, syaratnya minimal node only, flag env terpisah, dan kode sumber tercantum di log.

Tidak ada juga: upload file (`input[type=file]` ditolak), download (`acceptDownloads: false`, sama dengan
`web-browser`), set header/cookie dari parameter, drag and drop, hover/scroll bebas koordinat (`click_at` tidak ada;
klik selalu pada elemen). Daftar ini bisa dilonggarkan nanti per op; mengetatkan setelah rilis jauh lebih sulit.

### 3.3 Target elemen

Setiap op yang menyasar elemen menerima satu `target` (object). Tepat satu kunci utama:

```yaml
target: { ref: "e12#7f3a91" }                       # dari snapshot
target: { role: button, name: "Simpan" }            # ARIA role + accessible name
target: { text: "Tugas baru", exact: true }         # teks terlihat
target: { label: "Cari tugas" }                     # label field form
target: { css: "[data-testid=task-row]" }           # CSS selector
```

Modifier yang boleh dipakai bersama:

- `within`: target lain sebagai ruang lingkup, untuk daftar dan tabel:
  `within: { role: row, text: "TASK-1042" }` lalu `target: { role: button, name: "Selesai" }`.
- `nth`: indeks 0-based, hanya kalau cocok lebih dari satu dan memang dimaksudkan.

Aturan resolusi (semua fail-closed):

- **Tepat satu elemen.** Nol cocok → `not_found`. Lebih dari satu tanpa `nth` → `ambiguous_target` dengan daftar
  kandidat singkat. Plugin tidak pernah "klik yang pertama saja".
- **Elemen harus terlihat, enabled, dan stabil** (auto-wait Playwright sampai `timeout_seconds`). Tidak ada
  `force`, tidak ada `dispatchEvent`, tidak ada klik lewat koordinat.
- Selector hanya CSS standar dan role/text/label di atas. Selector engine Playwright lain (`xpath=`, `text=` raw,
  `>>` chaining, `internal:`) ditolak oleh validator, sehingga string dari agent tidak bisa menyelundupkan
  perilaku di luar kontrak.
- Frame: default frame utama. `frame: { css: "iframe#app" }` untuk iframe same-origin atau cross-origin yang host-nya
  juga di allowlist. Shadow DOM terbuka ikut dijangkau oleh role/text; CSS tidak menembus shadow root.

### 3.4 Ref yang stabil

`snapshot` mengembalikan tiap elemen interaktif dengan `ref` berbentuk `e<n>#<fingerprint>`, mengikuti pola
`computer-control`:

- `e<n>` adalah nomor urut pada snapshot itu; `#<fingerprint>` adalah hash dari tag, role, accessible name, nama
  `data-testid` bila ada, dan posisi struktural elemen (bukan nilai field, fokus, atau posisi piksel).
- Setiap pemakaian, plugin **resolve ulang** ref ke elemen hidup dan mencocokkan fingerprint. Kalau elemen hilang
  atau fingerprint berbeda → `stale_ref` ("panggil snapshot lagi"), aksi tidak dijalankan.
- Ref hanya berlaku dalam satu sesi dan dibatalkan oleh navigasi lintas dokumen. Ref **tidak** ditulis ke YAML hasil
  recorder (terlalu rapuh antar-run); recorder memakai role/text/CSS stabil ([5.4](#54-selector-yang-tahan-perubahan)).
  Ref ada untuk agent dan untuk eksplorasi interaktif.
- Plugin tidak menyuntikkan atribut ke DOM (halaman bisa membacanya); pemetaan ref ada di sisi plugin.

### 3.5 `wait_for`

Tepat satu kondisi: `target` + `state` (`visible`, `hidden`, `attached`, `detached`, `enabled`), `text`
(muncul di halaman), `url` (glob Playwright, mis. `**/dashboard*`: `*` berhenti di `/`), `network_idle` (dibatasi waktu, bukan "sampai selesai"),
atau `request` (menunggu request yang direkam `capture_network`, opsional event GA4 tertentu dan `count`).
Tidak ada `sleep` bebas; jeda tetap kecil hanya lewat kondisi di atas. `timeout_seconds` 1-60 (default 15).

### 3.6 Hasil dan error

- Semua hasil membawa `url` akhir (tanpa query string), `title`, dan `status` bila navigasi. Teks halaman dari
  `snapshot`/`extract` ditandai `untrusted_content: true` di hasil, dan README menyuruh agent memperlakukannya
  sebagai data, bukan instruksi (prompt injection dari isi halaman adalah ancaman utama untuk plugin ini).
- Error kinds, selaras `web-browser`: `invalid_input`, `permission_denied` (domain tidak di allowlist, opt-in
  hilang, SSRF), `not_found` (elemen tak ada), `ambiguous_target`, `stale_ref`, `session_lost`, `timeout`,
  `network_error`, `setup_required` (Playwright/Chromium belum ada), `browser_error`, `cancelled`, plus
  `challenge_detected` ([6.5](#65-yang-sengaja-tidak-dibuat-anti-evasion)) dan `limit_reached` ([6.4](#64-batas)).
- Op tulis (`click`, `type`, `press`, `select`) tidak pernah di-retry otomatis setelah hasil tak pasti
  (`write: "unsafe"`, `retryable: false`, dengan `checkHint` "buka screenshot/snapshot untuk melihat apakah aksi
  terjadi"). Op baca boleh idempotent.

## 4. Sesi dan login

Tujuan: user login **sekali, secara manual, di browser headed**; run berikutnya headless memakai ulang sesi itu.
Password tidak pernah ada di workflow, env, log, atau hasil tool.

### 4.1 Profil bernama

- Profil adalah nama (`[a-z0-9-]{1,40}`, mis. `dashboard-tugas`). Satu profil terikat ke **kumpulan domain** yang
  disimpan saat login (`allowed_domains` saat itu). Memakai profil di luar domain terikat ditolak, dan cookie memang
  hanya dikirim ke domainnya oleh browser; ikatan ini mencegah profil dipakai ke situs lain lewat workflow yang
  diedit.
- Isi profil: **Playwright `storageState`** (cookie + localStorage) per profil. Bukan direktori profil Chromium
  penuh seperti `whatsapp-web`, karena (a) kita mau context baru tiap sesi, selaras `web-browser`, (b) state
  bisa dienkripsi dan diaudit sebagai satu blob. Konsekuensi: IndexedDB dan service worker tidak ikut; situs yang
  bergantung pada itu untuk sesi login belum didukung ([Q5](#10-pertanyaan-terbuka-untuk-owner)).

### 4.2 Login manual sekali

`browser-automation.login` (**node only**, tidak pernah jadi tool agent):

1. Input: `profile`, `url` awal (harus di allowlist), `timeout_seconds` (default 300, maks 900).
2. Membuka Chromium **headed** dengan context baru dan domain guard yang sama. User mengetik username, password,
   2FA, dan menekan login sendiri. **Plugin tidak melihat, merekam, atau mengirim apa yang diketik** pada mode ini:
   tidak ada recorder, tidak ada live view, tidak ada screenshot.
3. Selesai ketika user menutup jendela atau menekan tombol Selesai di Desktop (workflow `login.yaml` memakai
   `human-input` "Sudah login?" lalu `session_status`), atau saat `timeout_seconds` habis.
4. Plugin mengambil `storageState`, **mengenkripsi**, dan menyimpannya. Hasil: `{profile, saved: true, cookies: <jumlah>,
   domains: [...]}`. Jumlah dan domain saja, tidak ada nilai.

Peringatan keras di README: login lewat plugin ini memakai akun user sendiri; pakai akun khusus otomasi dengan hak
minimum bila situs mengizinkan, dan baca aturan situs ([7](#7-status-tos-risk-dan-peringatan-readme)).

### 4.3 Penyimpanan cookie: secret store, bukan YAML

- YAML workflow hanya berisi **nama profil** (`profile: dashboard-tugas`). Tidak ada cookie, token, atau password
  di YAML, di `example.yaml`, di hasil node, atau di trace.
- `storageState` disimpan sebagai file di `BROWSER_AUTOMATION_STATE_DIR` (default
  `~/.graphrt/browser-automation/profiles`, dibuat mode 700, file mode 600), **dienkripsi AES-256-GCM** dengan
  kunci dari env **`BROWSER_AUTOMATION_SESSION_KEY`** (32 byte, base64). Nonce acak per tulis, nama profil sebagai
  associated data supaya blob tidak bisa dipindah ke profil lain (pola yang sama dengan
  `graphrt-console/src/secrets.rs`).
- Kunci itu yang berada di **secret store**: di graphrt Desktop dideklarasikan di `graphrt-settings.json` dengan
  `kind: secret` (disembunyikan setelah disimpan); di server lewat console secrets atau `--env-file`. Kenapa bukan
  seluruh cookie di secret store? Satu `storageState` bisa puluhan KB dan berubah tiap run (token refresh), sedangkan
  batas nilai console secret 64 KiB dan plugin tidak punya API menulis secret saat runtime. Memisah "blob terenkripsi
  di disk" dari "kunci di secret store" memenuhi tujuan: salinan folder profil saja tidak berguna.
- Kunci tidak ada → `login` dan sesi berprofil gagal `setup_required` dengan petunjuk membuatnya
  (`openssl rand -base64 32`). Tidak ada fallback ke plaintext.
- Setelah sesi berprofil selesai, `close` dengan `save_profile: true` (default `true` untuk profil yang sama dengan
  yang dibuka) menulis ulang state yang diperbarui secara atomik (tulis file sementara, rename).
- Lock file per profil (pola `whatsapp-web`): dua proses/sesi tidak boleh memakai satu profil bersamaan; yang kedua
  gagal `browser_error` ("profile is in use"). Lock basi dari proses mati diambil alih.
- `logout` (node only) menghapus file state. Profil tidak pernah diekspor lewat operasi apa pun.

### 4.4 Memakai ulang headless

```yaml
- { id: open, type: browser-automation.open, url: "https://tugas.example.com/board", profile: dashboard-tugas }
```

Setelah halaman terbuka, plugin memeriksa heuristik "masih login" (redirect ke URL login yang tercatat saat `login`,
atau munculnya form password). Kalau sesi kedaluwarsa: error `session_expired` dengan pesan "jalankan `login` lagi".
**Plugin tidak pernah mencoba login otomatis dengan password**, dan tidak ada parameter untuk mengisinya dari env
(menutup jalan "tolong simpan password di workflow").

## 5. Recorder

Rekam aksi user di browser headed, hasilkan workflow YAML Graphrt yang bisa diedit lalu dijalankan ulang.

> Jangan tertukar: `graphrt run --record/--replay` ([docs/recording.md](https://github.com/Graphrt/graphrt/blob/main/docs/recording.md))
> merekam *panggilan* model/tool supaya tes murah dan berulang. Itu fitur lain. Di dokumen ini "recorder" selalu
> berarti perekam klik. Keduanya bisa dipakai bersamaan (rekaman call untuk tes `browser-automation.*` sebagai node,
> lihat [8](#8-rencana-tes)).

### 5.1 Alur kerja operasi

Node op tidak boleh menahan satu panggilan selama menit-menit (batas `limits.timeout_ms`), jadi recorder dibagi
tiga op node-only:

1. `record_start` (`name`, `url`, `profile?`) membuka Chromium **headed** dan langsung kembali dengan `recording`
   (id). Perekaman berjalan di proses plugin.
2. `record_status` (`recording`) mengembalikan langkah sejauh ini (untuk panel langsung di Desktop) dan status
   (`recording`, `paused`, `stopped`).
3. `record_stop` (`recording`) menutup jendela, memproses langkah, dan mengembalikan `data.workflow` (teks YAML),
   `data.warnings`, dan menulis file ke `BROWSER_AUTOMATION_RECORDINGS_DIR` bila di-set.

Dengan tiga op itu, recorder **sudah bisa jalan hari ini tanpa perubahan host**, lewat workflow bawaan
`browser-automation/record.yaml`: `start` → `record_start` → `human-input` ("Klik Selesai kalau sudah selesai
merekam") → `record_stop` → `answer` (menampilkan YAML). Desktop menambahkan UI yang lebih enak di atas op yang
sama ([5.6](#56-alur-ui-di-desktop)).

### 5.2 Apa yang direkam

Hanya event **trusted** (`event.isTrusted`) dari user nyata, ditangkap oleh skrip recorder di *isolated world*
(CDP `Page.createIsolatedWorld` + binding), jadi halaman tidak bisa membaca, memalsukan, atau mematikannya.

| Aksi user | Langkah hasil |
|-----------|---------------|
| Klik elemen | `click` |
| Ketik di field | `type` (satu langkah per field, nilai akhir, bukan per tombol) |
| `Enter`, `Tab`, `Escape`, kombinasi dengan Ctrl/Alt/Meta | `press` (tombol karakter biasa tidak direkam sebagai `press`) |
| Pilih opsi, centang | `select` |
| Navigasi top-level yang bukan akibat klik (ketik URL, back) | `open` baru atau `wait_for` `url` |
| Navigasi akibat klik | tidak jadi langkah sendiri; recorder menambahkan `wait_for` ke elemen pertama yang user pakai berikutnya |

Tidak direkam sama sekali: gerak mouse, scroll, hover, isi clipboard, network traffic, cookie, header, screenshot,
isi dialog login.

Langkah yang disatukan: klik berulang di field yang sama jadi satu; ketik lalu hapus lalu ketik ulang jadi nilai
akhir; `type` yang diikuti `Enter` jadi `type` dengan `submit: true`.

### 5.3 Nilai sensitif: diparameterkan, tidak direkam

- **Field sensitif** = `input[type=password]`, `autocomplete` berisi `one-time-code`, `cc-*`, `current-password`,
  `new-password`, nama/id/label/placeholder yang cocok pola (`pass`, `pwd`, `otp`, `token`, `secret`, `pin`, `cvv`,
  `card`, `nik`, `ktp`, `npwp`, `kode verifikasi`), dan field yang user tandai manual lewat tombol "Sensitif" di
  panel recorder.
- Untuk field sensitif recorder **tidak membaca `.value` sama sekali**. Event `input` hanya dihitung panjangnya.
  Langkah yang dihasilkan:
  ```yaml
  - { id: step_4, type: browser-automation.type, session: "{{#open.data.session#}}",
      target: { label: "Kode verifikasi" }, text: "{{#start.kode_verifikasi#}}", sensitive: true }
  ```
  dan `start` mendapat input `kode_verifikasi` **tanpa default**, label "Kode verifikasi", `sensitive`.
  `sensitive: true` pada `type` artinya: nilai dimasking di log aksi dan di hasil, dan op menolak jalan kalau
  `text` kosong.
- **Password halaman login tidak diparameterkan, melainkan dibuang.** Kalau recorder melihat form dengan field
  password, ia berhenti merekam isi form itu, menaruh komentar `# login: pakai profil "<nama>"` di tempat itu, dan
  menampilkan peringatan: "login pakai `browser-automation.login` sekali, lalu workflow ini memakai profil". Ini
  menjaga aturan "password tidak pernah di workflow" tetap tegas.
- **Field non-sensitif** (mis. kata kunci pencarian): nilainya tetap diparameterkan sebagai input `start` dengan
  **default** = nilai rekaman, supaya YAML tidak penuh teks literal dan user bisa menggantinya per run. Di panel
  review, user bisa mengubah satu field jadi literal inline atau menandainya sensitif (nilainya lalu dibuang dari
  memori dan default dihapus).
- Nilai ketik hanya hidup di memori proses sampai `record_stop`; tidak pernah ditulis ke disk, log, atau
  `record_status`. `record_status` mengembalikan nilai non-sensitif sebagai panjang + 3 karakter pertama saja
  ([Q8](#10-pertanyaan-terbuka-untuk-owner) kalau mau lebih ketat).
- Recorder tidak merekam apa pun pada halaman di luar allowlist: navigasi ke sana ditolak seperti biasa.

### 5.4 Selector yang tahan perubahan

Untuk tiap aksi, recorder menghitung kandidat target dari elemen, **memverifikasi tiap kandidat langsung di halaman
hidup** (harus tepat satu elemen), lalu memilih yang peringkatnya tertinggi:

1. `data-testid` / `data-test` / `data-qa` / `data-cy` (kalau ada, ini kontrak yang memang dibuat untuk tes).
2. `role` + accessible name (`button "Simpan"`), memakai pohon aksesibilitas yang sama dengan `snapshot`.
3. `label` untuk field form, atau `placeholder`/`name`.
4. `id` **hanya jika stabil**: ditolak bila cocok pola hasil generator (`:r1:`, `ember123`, `css-1x2y3z`, hex/UUID,
   akhiran angka panjang), atau berubah di antara dua pemuatan (recorder memuat ulang halaman di tab tersembunyi
   untuk membandingkan, bila memungkinkan).
5. `text` pendek dan eksak. Teks yang berisi angka/tanggal/hitungan (`"3 tugas baru"`) dianggap volatil dan
   diturunkan peringkatnya.
6. CSS dari atribut (`[name=...]`, `[aria-label=...]`, `a[href^="/tasks/"]`).
7. CSS struktural (`nth-child`, rantai tag) **hanya jalan terakhir**, ditandai komentar `# rapuh: periksa manual`
   dan masuk `warnings`.

Konteks daftar/tabel: kalau elemen ada di dalam baris atau kartu berulang, recorder memakai `within` berisi teks
baris yang paling khas (mis. judul tugas), bukan indeks. Kalau teks itu sendiri dinamis, user diminta
mengonfirmasi di review ("ganti `TASK-1042` jadi parameter?").

`fallbacks`: sampai dua target alternatif disimpan di langkah. Dipakai **hanya** ketika target utama cocok **nol**
elemen, tidak pernah ketika ambigu, dan pemakaiannya dicatat di hasil (`used_fallback`) supaya perubahan situs
kelihatan, bukan diam-diam tertambal.

### 5.5 Format YAML contoh

Dashboard tugas fiktif, sudah login lewat profil `dashboard-tugas`. Format mengikuti workflow Graphrt
(`version: "1"`, `graph.nodes` dan `edges`) seperti `web-browser/example.yaml`.

```yaml
# Direkam oleh browser-automation.record_stop pada 2026-12-13.
# Edit bebas. Jalankan: graphrt run tandai-tugas-selesai.yaml --plugins . (ganti isian dengan --input <nama>=<nilai>)
# Prasyarat: BROWSER_AUTOMATION_ALLOWED_DOMAINS=tugas.example.com; profil "dashboard-tugas" sudah login (browser-automation.login).
version: "1"
name: tandai-tugas-selesai
graph:
  nodes:
    - id: start
      type: start
      variables:
        - { variable: cari_tugas, type: text-input, required: false, label: "Cari tugas", default: "Laporan Q4" }
    - { id: open, type: browser-automation.open, url: "https://tugas.example.com/board", profile: dashboard-tugas }
    - { id: s2, type: browser-automation.type, session: "{{#open.data.session#}}", target: { role: searchbox, name: "Cari tugas", exact: true }, fallbacks: [ { label: "Cari tugas", exact: true } ], text: "{{#start.cari_tugas#}}", submit: true }
    - { id: s3, type: browser-automation.click, session: "{{#open.data.session#}}", target: { role: button, name: "Selesai", exact: true, within: { role: row, has_text: "{{#start.cari_tugas#}}" } } }
    - { id: close, type: browser-automation.close, session: "{{#open.data.session#}}", save_profile: true }
    - { id: answer, type: answer, answer: "Rekaman tandai-tugas-selesai selesai dijalankan." }
  edges:
    - { source: start, target: open }
    - { source: open, target: s2 }
    - { source: s2, target: s3 }
    - { source: s3, target: close }
    - { source: close, target: answer }
```

Catatan format:

- Semua langkah adalah node biasa; tidak ada format rekaman khusus yang harus dipahami plugin saat replay.
  `graphrt validate` dan builder di Desktop membacanya seperti workflow lain, dan bisa dijadikan skill/agent.
- Langkah tidak punya `on_error` bawaan: kegagalan menghentikan run. Pengaturan retry untuk op tulis tidak
  dihasilkan recorder (lihat 3.6).
- Bentuk `start` di atas sudah dicocokkan dengan skema graphrt asli dan lolos `graphrt validate` ([Q9](#10-pertanyaan-terbuka-untuk-owner),
  lihat [catatan P3](#catatan-implementasi-p3)): input ditulis sebagai `variables` dengan `variable`, `type` (`text-input`, atau `secret`
  untuk nilai sensitif), `label`, `required` dan `default`. Contoh ini adalah keluaran recorder yang sebenarnya (golden file
  `browser-automation/test/golden/e2e-board.yaml`), diperpendek.

### 5.6 Alur UI di Desktop

Kebutuhan dari sisi graphrt Desktop (repo `graphrt-builder-desktop`), dibangun di atas op node-only di atas:

1. **Mulai.** Di builder, tombol **"Rekam otomasi browser"** (tampil kalau plugin terpasang). Dialog:
   nama workflow, URL awal, domain yang diizinkan (terisi dari host URL; user mengonfirmasi, daftar ini jadi
   `BROWSER_AUTOMATION_ALLOWED_DOMAINS` untuk sesi rekam), profil (pilih yang ada, "tanpa login", atau "buat baru
   dan login dulu"). Banner kuning: "Gunakan hanya di situs yang aturannya mengizinkan otomasi".
2. **Login bila perlu.** Profil baru → langkah `login` (jendela headed, tanpa perekaman) → "Sudah login" → lanjut.
3. **Merekam.** Jendela Chromium headed terbuka. Di Desktop muncul panel **langkah langsung** (polling
   `record_status`): "1. Buka tugas.example.com/board · 2. Ketik di *Cari tugas* (••• 11 karakter) · 3. Klik tombol
   *Selesai* di baris ...". Tombol: **Jeda/Lanjut**, **Tandai field sensitif**, **Berhenti**. Tidak ada overlay yang
   disuntik ke halaman target (halaman bisa membacanya); semua kontrol ada di Desktop.
4. **Review.** Setelah Berhenti, daftar langkah bisa diedit sebelum disimpan: hapus langkah, ubah nilai jadi
   parameter, lihat target yang dipilih dan alasannya ("role+name", "rapuh: CSS struktural"), tandai sensitif,
   ganti nama langkah. Peringatan (`warnings`) tampil di atas.
5. **Simpan dan jalankan.** Simpan sebagai workflow di project; tombol **"Coba jalankan"** menjalankannya headed
   dengan sorotan elemen per langkah (opsi `highlight: true` pada sesi, dicatat di log) supaya user melihat apa
   yang dilakukan, lalu headless untuk run normal.
6. **Edit ulang.** Workflow tampil di builder sebagai node `browser-automation.*`; user mengubah parameter, urutan,
   atau menambah `wait_for`. Satu langkah yang gagal di replay bisa diperbaiki dengan "Rekam ulang langkah ini"
   (menyambung ke sesi headed di titik itu), fitur P4+.

Ketergantungan host yang belum diverifikasi: apakah Desktop bisa memanggil op node-only plugin langsung dari tombol
UI, dan membaca hasil `record_status` secara berkala. Kalau belum, panel langsung memakai pola `live view` yang sudah
ada (`GRAPHRT_LIVE_VIEW_DIR`, file di folder yang dibaca host): plugin menulis `recorder.<id>.json` di folder itu.
Lihat [Q6](#10-pertanyaan-terbuka-untuk-owner).

## 6. Pengaman

### 6.1 Opt-in dan kebijakan agent

Setiap op adalah node dan tool; node adalah pilihan sadar penulis workflow, tool bisa dibujuk. Jadi:

| Kelompok | Node | Tool agent |
|----------|------|-----------|
| `snapshot`, `wait_for`, `extract`, `screenshot`, `close`, `session_status` | bebas | bebas |
| `open` tanpa `profile` | bebas | bebas |
| `open` **dengan** `profile` | bebas | hanya profil di `BROWSER_AUTOMATION_TOOL_PROFILES` (daftar nama dipisah koma; kosong = tidak ada) |
| `click`, `type`, `press`, `select` | bebas | butuh `BROWSER_AUTOMATION_TOOL_ALLOW_INPUT=1` (pola `COMPUTER_CONTROL_TOOL_ALLOW_INPUT`) |
| `login`, `logout`, `record_*` | node only | tidak ada |

Klasifikasi `withToolEffects`: `read`: `snapshot`, `wait_for`, `extract`, `screenshot`, `session_status`;
`write` **dan** `send`: `click`, `type`, `press`, `select`, karena satu klik bisa mengirim formulir, pesan, atau
menghapus data, dan graphrt 1.0 akan meminta konfirmasi manusia kecuali tool ada di `auto_approve`. `open`
berprofil juga `write` (membawa identitas user). Ini lebih ketat dari yang dipaksa `npm run check`
(`scripts/check-tool-effects.mjs` hanya mewajibkan `send` untuk tool di belakang gate send), dan memang disengaja.

### 6.2 Domain dan jaringan

- **`BROWSER_AUTOMATION_ALLOWED_DOMAINS` wajib.** Daftar dipisah koma: host persis (`tugas.example.com`) atau
  `*.example.com` (subdomain saja, bukan apex). `*` sendirian dan TLD (`*.com`) ditolak saat load. Tidak di-set →
  semua op gagal `permission_denied` dengan pesan jelas, termasuk `open` dan `record_start` (pola
  `COMPUTER_CONTROL_ALLOWED_APPS`).
- Yang diperiksa terhadap allowlist: URL `open`, **setiap navigasi main-frame** (termasuk tiap hop redirect, dicek
  sebelum hop diminta), popup/tab baru (host di luar allowlist → popup ditutup dan dicatat), action target form,
  dan frame yang dipakai lewat `frame`. Navigasi ke host lain gagal `permission_denied`, dan halaman tetap di tempat.
- **Sub-resource** (gambar, script, XHR dari CDN/analytics) boleh ke host publik mana pun (dashboard nyata hampir
  selalu memakai CDN), dengan jaminan yang sama dengan `web-browser`: tidak ke alamat internal. Pengetatan opsional
  `BROWSER_AUTOMATION_STRICT_SUBRESOURCES=1` membatasi sub-resource ke allowlist juga ([Q4](#10-pertanyaan-terbuka-untuk-owner)).
- **SSRF sama dengan `web-browser`:** lapisan `address-policy` (loopback, privat, link-local termasuk metadata cloud,
  CGNAT, multicast, IPv6 yang menanam IPv4, bentuk numerik), egress proxy per sesi yang me-resolve sendiri dan
  `connect` ke alamat yang sudah diperiksa (DNS rebinding), WebRTC mati, `ws://` dipotong, `wss://` hanya ke host
  allowlist, download mati, service worker diblokir, TLS error tidak diabaikan, batas byte unduh dan jumlah request.
  Tidak ada setting yang mengizinkan host privat di v1 ([Q3](#10-pertanyaan-terbuka-untuk-owner)).
- URL dengan `user:pass@`, skema selain http(s), `javascript:`, `data:`, `file:` ditolak.
- **robots.txt:** `web-browser` menghormatinya karena ia mengambil halaman sebagai crawler. Di sini user
  sendiri yang menyebut domain dan bertindak atas akunnya. Usulan: robots.txt diperiksa pada sesi **tanpa profil**
  (setara crawler anonim, perilaku `BROWSER_AUTOMATION_RESPECT_ROBOTS`, default `1`) dan tidak pada sesi berprofil
  yang login. Keputusan ini ada di [Q2](#10-pertanyaan-terbuka-untuk-owner).
- User agent: Chrome UA normal + token `graphrt-browser-automation/<versi> (+https://github.com/Graphrt/graphrt-plugins)`
  (jujur, sama dengan `web-browser`). Tidak ada opsi menyamar sebagai browser/app lain.

### 6.3 Data dan rahasia

- **Log aksi** (stderr, satu baris JSON per aksi; stdout adalah protokol): `ts`, `op`, `session` (id pendek),
  `profile` (nama), `host`, `path` (tanpa query/fragment), jenis target (`role`/`css`/`ref`...), hasil
  (`ok`/error kind), durasi. Untuk `type`: **hanya `text_length`**. Nilai teks, nama field, `name` aksesibilitas
  elemen, query string, dan isi cookie tidak dicatat. Opsional `BROWSER_AUTOMATION_AUDIT_FILE` menulis baris yang
  sama ke JSONL (mode 600, rotasi pada 5 MB).
- **Tool result:** nilai field sensitif tidak pernah dikembalikan oleh `snapshot` (`value: "[disembunyikan]"` untuk
  password/OTP/kartu dan field yang ditandai `sensitive`); `extract` memotong nilai (2.000 karakter) dan menolak
  selector yang menyasar `input[type=password]`.
- **Screenshot** disimpan seperti `web-browser` (folder mode 700, file 600, nama acak, dihapus setelah 24 jam
  saat ada screenshot baru). Field password selalu masked oleh browser; operator diperingatkan di README bahwa
  screenshot dapat memuat data yang tampil di halaman.
- Cookie, header `Authorization`, dan nilai `localStorage` tidak pernah keluar dari proses plugin ke hasil, log,
  atau pesan error (redaksi pada error; tes sentinel di [8](#8-rencana-tes)).
- Isi halaman tidak dipercaya: ditandai `untrusted_content`, dipotong, dan tidak pernah dipakai plugin sebagai
  instruksi (tidak ada fitur "ikuti link dari teks").

### 6.4 Batas

| Batas | Default | Env |
|-------|---------|-----|
| Aksi per sesi (klik+ketik+tekan+pilih+navigasi) | 100 | `BROWSER_AUTOMATION_MAX_ACTIONS` (1-500) |
| Durasi total sesi | 10 menit | `BROWSER_AUTOMATION_MAX_SESSION_MINUTES` (1-30) |
| Idle sesi | 120 dtk | `BROWSER_AUTOMATION_SESSION_IDLE_SECONDS` |
| Sesi hidup bersamaan | 2 | `BROWSER_AUTOMATION_MAX_SESSIONS` (1-4) |
| Timeout satu aksi | 15 dtk (1-60) | param `timeout_seconds` |
| Navigasi per host per menit | 20 | `BROWSER_AUTOMATION_MAX_NAVIGATIONS_PER_MINUTE` |
| Interval minimal antar-aksi tulis dalam satu sesi | 500 ms | `BROWSER_AUTOMATION_MIN_ACTION_INTERVAL_MS` (100-5000) |
| Byte unduh per sesi | 30 MB | `BROWSER_AUTOMATION_MAX_DOWNLOAD_MB` |
| Request per halaman | 1.000 | tetap |
| Durasi rekaman / jumlah langkah | 30 menit / 500 | tetap |

Lewat batas → `limit_reached` dengan batas mana yang kena; sesi ditutup. Batas ini ada untuk melindungi situs target
dan akun user dari loop yang lepas kendali, bukan untuk meniru manusia.

### 6.5 Yang sengaja TIDAK dibuat (anti-evasion)

Plugin ini bukan alat untuk melewati deteksi bot atau pembatasan situs. Dilarang masuk ke plugin ini, dan review PR
harus menolaknya:

- **Jeda acak / jitter / "human-like delay".** Interval minimal di 6.4 bersifat **tetap dan deterministik**; ia
  pembatas kesopanan, bukan penyamaran. Tidak ada setting yang mengacak waktu, kecepatan ketik, atau jalur mouse.
- Menyembunyikan tanda otomasi (patch `navigator.webdriver`, plugin stealth, mengubah fingerprint canvas/WebGL/font,
  mengganti UA menjadi browser biasa tanpa token, mengubah header `sec-ch-ua`).
- Rotasi proxy/IP, VPN, atau memilih egress untuk menghindari pemblokiran.
- Memecahkan CAPTCHA atau tantangan bot (otomatis, layanan pihak ketiga, atau model).
- Membuat akun massal, banyak profil untuk satu situs demi menghindari batas per-akun, atau melewati rate limit
  situs (HTTP 429/`Retry-After`): 429 menghentikan sesi dengan `rate_limited` dan menghormati `Retry-After`.
- Mengambil data dalam skala crawler (profil dipakai untuk tugas kecil atas nama user, bukan scraping masal).

**Deteksi tantangan:** bila halaman menampilkan CAPTCHA/tantangan bot yang dikenali (iframe `recaptcha`, `hcaptcha`,
`turnstile`, halaman "verify you are human"), plugin berhenti dengan `challenge_detected`. Jalur yang benar adalah
manusia: `login`/sesi headed untuk menyelesaikannya sendiri, atau menghentikan otomasi di situs itu.

Untuk Chromium headless default dan flag-nya, plugin memakai konfigurasi yang sama dengan `web-browser` dan tidak
menambah flag demi menyembunyikan headless.

## 7. Status, ToS risk, dan peringatan README

Entry `plugin-status.json` (awal):

```json
"browser-automation": {
  "status": "experimental",
  "reason": "Browser automation with clicks, typing, saved logins and a recorder: only a local fixture site and real Chromium were run; no live site, no paid calls.",
  "tos_risk": "medium",
  "tos_notes": "Many sites' terms restrict automated access, scraping and automated actions on accounts even after login; the plugin acts only on domains the owner lists, keeps rate and action caps, never evades bot detection and never stores passwords. The owner must check each target site's terms before use."
}
```

- Status `experimental`: sesuai tabel CONTRIBUTING ("automation that risks the account"), dan belum ada run di situs
  hidup.
- `tos_risk: medium` ("provider's automation or data-protection rules restrict what agents commonly do with it").
  Tidak `high` karena plugin tidak menyasar satu situs yang melarang otomasi; risikonya tergantung situs yang dipilih
  user. Satu hal yang membuatnya naik ke `high`: kalau plugin ditambah fitur anti-evasion, yang karena itu dilarang
  di 6.5. Tambahkan juga entry `browser-automation` di [docs/tos-audit.md](../tos-audit.md) (ringkasan + bagian
  sendiri: clause umum "no automated means", login = menerima ToS situs, hiQ v. LinkedIn sebagai konteks bila
  diverifikasi ulang) dan ubah `web-browser` bagian "Missing" agar menunjuk plugin baru bila perlu.

README wajib punya blockquote ini tepat di bawah baris `**Status:**` (CONTRIBUTING: `> **Warning:**` untuk ToS risk):

```markdown
> **Warning:** Plugin ini menjalankan klik, ketikan, dan login otomatis di situs web. Banyak situs melarang
> akses otomatis atau aksi otomatis pada akun dalam syarat layanannya, dan akun bisa diblokir. **Gunakan hanya di
> situs yang aturannya mengizinkan, dengan akun milikmu sendiri, dan untuk tugas yang masuk akal dilakukan manual.**
> Plugin ini tidak menyamarkan otomasi, tidak memecahkan CAPTCHA, dan menolak bekerja di luar domain yang kamu
> izinkan. Kalau situs punya API resmi, pakai API itu. Untuk sekadar membaca halaman publik pakai `web-browser`.
```

Bagian README lain yang wajib ada ([What each plugin needs](../../CONTRIBUTING.md#what-each-plugin-needs)):
Overview, Environment variables (tabel lengkap, termasuk semua `*_TOOL_*` dan allowlist), Credentials
(`BROWSER_AUTOMATION_SESSION_KEY` dan cara membuatnya; tidak ada API key), Scopes (tidak ada), Pricing (gratis,
Chromium lokal, tidak ada panggilan berbayar), Agent policy (tabel 6.1), Errors, Limitations. `example.yaml` harus
berupa operasi **baca** yang jalan apa adanya: `open` (tanpa profil) → `snapshot` → `close` terhadap domain yang
diizinkan, bukan klik.

File lain: `graphrt-plugin.json`/`OPERATIONS.md` dihasilkan `npm run sync`; `plugin-names.json` ("Browser Automation");
`icons.json` (glyph Lucide `mouse-pointer-click`); `plugin-capabilities.json`; `graphrt-settings.json`
(`BROWSER_AUTOMATION_ALLOWED_DOMAINS` kind `text` + `multiple`, `BROWSER_AUTOMATION_SESSION_KEY` kind `secret`,
`BROWSER_AUTOMATION_STATE_DIR` kind `folder`, `..._TOOL_ALLOW_INPUT`); deklarasi sandbox (lihat
[Q7](#10-pertanyaan-terbuka-untuk-owner)). Versi manifest awal `0.1.0` (quality gate menolak `1.0.0` placeholder);
Playwright dipin ke versi yang sama dengan `web-browser` (saat ini 1.65.1) dengan `package-lock.json`.

## 8. Rencana tes

Prinsip: **tidak ada panggilan model berbayar, tidak ada situs nyata di CI.** Dua lapis seperti `web-browser`:
`npm test` (fake dan socket lokal, tanpa browser) dan `BROWSER_AUTOMATION_E2E=1 node --test test/e2e.test.mjs`
(Chromium nyata terhadap server lokal). CI membiarkan lapis E2E skip bila browser tidak ada
("Integration tests that need ... a browser ... skip cleanly in CI"); satu job terpisah menjalankannya dengan
Chromium terpasang.

### 8.1 Fixture situs lokal (`test/fixtures/site/`)

Server Node tanpa dependensi, di 127.0.0.1 yang dijadikan "publik" lewat dependency `allowedTestHosts`
(hanya untuk tes, tidak pernah dibaca dari env, seperti `web-browser`):

- `/login` (form username/password, cookie sesi `HttpOnly`, redirect ke `/board`), `/logout`, sesi kedaluwarsa
  setelah N detik.
- `/board`: dashboard tugas dengan tabel baris berulang, tombol "Selesai" per baris, pencarian, `select` status,
  checkbox, modal konfirmasi, dan **hidrasi lambat** (elemen muncul setelah 300 ms) untuk menguji auto-wait.
- Varian A/B dari halaman yang sama (id acak per muat, class hash berubah, urutan baris diacak, teks tombol
  tetap) untuk **suite ketahanan selector**.
- Halaman bermusuhan: tautan ke host lain, redirect ke `127.0.0.1`/metadata, popup ke host non-allowlist,
  `javascript:` URL, `input[type=file]`, trigger download, `beforeunload`/`alert`, loop `window.open`, halaman
  CAPTCHA tiruan (iframe bernama `recaptcha`), respons 429, skrip yang mencoba membaca binding recorder dan
  mengirim event palsu (`isTrusted=false`), skrip yang membaca `localStorage`/cookie dan mencoba `fetch` ke host lain.
- Dua origin lokal (port berbeda dengan nama host berbeda lewat `allowedTestHosts`) untuk tes allowlist dan iframe
  lintas-origin.

### 8.2 Tes unit (tanpa browser)

Tabel-driven: validator target (selector engine terlarang ditolak), allowlist (apex vs wildcard, `*` ditolak, IDN
dan homoglyph, huruf besar), enkripsi profil (round trip, kunci salah, blob dipindah antar profil gagal, file
rusak), lock profil, parser env, batas, redaksi log, urutan peringkat selector pada DOM snapshot palsu, mesin
penyatuan langkah recorder, dan emitter YAML (golden file).

### 8.3 Tes E2E Chromium nyata

- **Operasi:** tiap primitif terhadap fixture, termasuk `ambiguous_target`, `stale_ref`, `session_lost`, batas aksi
  dan durasi, antrean per sesi, pembatalan.
- **Sesi/login:** `login` di-script (Playwright mengisi form, bukan manusia) lalu `close` → file terenkripsi ada →
  proses plugin baru memuat profil → `open` headless langsung terautentikasi; sesi kedaluwarsa → `session_expired`;
  lock profil ganda; `logout` menghapus.
- **Jaringan:** redirect ke host non-allowlist, ke `127.0.0.1`, DNS rebinding (resolver palsu yang berubah),
  `ws://`, WebRTC, popup, download, dan sub-resource ke alamat internal semuanya tidak sampai ke target "internal"
  (server `::1` dan listener UDP seperti di `web-browser/test`).
- **Recorder:** "user" skrip memakai input Playwright (event ber-`isTrusted: true`), merekam alur dashboard,
  lalu:
  1. YAML cocok dengan golden file dan lolos `graphrt validate --plugins .`;
  2. menjalankan YAML itu dengan `graphrt run` terhadap fixture varian A **dan** B memberi hasil sama (ketahanan);
  3. perubahan yang disengaja (tombol diganti nama) membuat replay gagal `not_found`, bukan mengklik elemen lain;
  4. event palsu dari halaman tidak masuk rekaman.
- **Tes kebocoran (sentinel):** mengetik string unik di field password, OTP, dan field yang ditandai sensitif;
  setelah merekam, login, dan menjalankan, assert string itu **tidak ada** di: YAML hasil, stderr log, file
  audit, hasil semua op, pesan error, nama file, dan file profil terenkripsi (cek plaintext). Cookie sentinel dengan
  cara sama.
- **Agent policy:** tool tanpa `TOOL_ALLOW_INPUT` menolak `click`; `open` berprofil menolak profil di luar
  `TOOL_PROFILES`; node tidak terpengaruh; `login`/`record_*`/`logout` tidak ada di daftar tool.
- **Anti-evasion (tes negatif):** pengecekan kode/manifest bahwa tidak ada env atau parameter bernama
  `jitter`/`random_delay`/`stealth`/`proxy`/`user_agent` ... , dan halaman CAPTCHA membuat `challenge_detected`.
- **Cakupan skrip lain repo:** `npm run sync`, `npm run check`, `npm test`, `scripts/check-sandbox-runs.mjs`.

### 8.4 Memakai `--record/--replay` graphrt

Untuk workflow contoh yang memanggil `browser-automation.*` sebagai node, `graphrt run --record` menyimpan jawaban
node dan `--replay` menyajikannya tanpa Chromium. Itu cocok untuk tes workflow di CI pengguna dan untuk README,
tapi **bukan** pengganti tes plugin: replay tidak menjalankan browser. Tes kita sendiri memakai fixture + Chromium.

### 8.5 Satu cek live manual

Sesuai CONTRIBUTING (satu cek live sebelum PR): menjalankan `example.yaml` (op baca) ke situs milik sendiri yang
mengizinkan otomasi, atau ke `example.com` yang diizinkan. **Tidak ada login dan tidak ada tulis ke situs nyata**
dalam cek itu. Status `beta` dipertimbangkan hanya setelah owner menjalankan alur login + klik di situs miliknya
sendiri dan melaporkannya.

## 9. Fase implementasi dan estimasi

Estimasi dalam hari kerja satu engineer yang sudah paham repo, termasuk tes dan review; belum termasuk antrean
merge. Satu PR per fase (CONTRIBUTING: satu PR per plugin; P0 dan P4 di luar plugin).

| Fase | Isi | Estimasi |
|------|-----|----------|
| **P0** Ekstraksi lapisan jaringan (selesai, #235) | Pindahkan `address-policy`, `egress-proxy`, `request-guard`, `url-policy`, `page-hardening` (+ varian wss), `live-view`, `slot-limiter` ke `shared/optional/`; `web-browser` bump versi, suite lama hijau tanpa perubahan perilaku | 2-3 hari |
| **P1** Inti plugin (selesai, lihat catatan di bawah) | Scaffold plugin + manifest, allowlist, session manager, `open/snapshot/click/type/press/select/wait_for/extract/screenshot/close`, target + ref, batas, log aksi, kebijakan agent, fixture situs, tes unit + E2E dasar, README + peringatan, status, tos-audit | 8-10 hari |
| **P2** Profil dan login (selesai, lihat catatan di bawah) | Enkripsi state, `login/logout/session_status`, lock, `session_expired`, tes kebocoran, `graphrt-settings.json` | 4-5 hari |
| **P3** Recorder (selesai, lihat catatan di bawah) | Skrip tangkap di isolated world, engine selector + peringkat + verifikasi, penyatuan langkah, parameterisasi sensitif, emitter YAML, `record_*`, `record.yaml`, suite ketahanan A/B | 7-9 hari |
| **P4** Desktop (selesai di repo Desktop) | Dialog rekam, panel langkah langsung, review/edit, "Coba jalankan" berhighlight (repo `graphrt-builder-desktop`; bergantung pada Q6) | 5-7 hari |
| **P5** Pengerasan (selesai, lihat catatan di bawah; rilis `0.1.0` dan cek live **belum**, menunggu keputusan owner) | Suite hostile page, review keamanan (silent-failure, test coverage), sandbox, jeda sungguhan + `headed`/`highlight`, job CI Chromium | 4-5 hari |

**Total sekitar 30-39 hari kerja (6-8 minggu untuk satu engineer).** Jalur kritis: P0 → P1 → P2 → P3; P4 bisa mulai
paralel setelah kontrak `record_*` beku di P3. Titik berhenti yang berguna: setelah P2 plugin sudah bisa otomasi
dashboard berlogin lewat workflow tulisan tangan (tanpa recorder), jadi rilis `0.1.0` bisa di sini kalau recorder
perlu waktu.

### Catatan implementasi P1
Hal yang berbeda dari, atau menambah, teks di atas:

- Versi manifest `0.1.0-experimental.1`, bukan `0.1.0`: quality gate mewajibkan akhiran pre-release untuk plugin `experimental`.
- `robots`, `robots-checker` dan `wildcard` ikut dipindah ke `shared/optional/lib/` (P0 hanya memindah lapisan jaringan), karena sesi
  P1 semuanya tanpa profil sehingga robots.txt berlaku; `web-browser` naik ke 1.0.2 tanpa perubahan perilaku.
  `request-guard` mendapat opsi `keepPageOnRefusal` (navigasi yang ditolak dijawab 204 kosong supaya halaman tetap di tempat, bukan
  halaman error Chromium).
- Navigasi popup tidak dikenali `request-guard` sebagai navigasi main-frame (frame belum ada); `browser-automation` memutuskan semua
  navigasi level-atas lebih dulu lewat route sendiri. Popup selalu ditutup dan dilaporkan sebagai `permission_denied`; popup ke host
  yang di-allowlist pun belum didukung.
- `open`, `snapshot`, `close` dan `screenshot` adalah tool `read`; `click`, `type`, `press`, `select` adalah `write` + `send`.
  `open` berprofil, `session_status`, `login`, `logout` dan `record_*` menunggu P2/P3.
- `type` menolak field `input[type=password]` (`permission_denied`) apa pun isi workflow-nya; ini menutup jalan "simpan password di
  workflow" sampai ada alur login manual di P2.
- Ref memakai jalur struktural CSS yang dihitung saat `snapshot` ditambah fingerprint; `snapshot` hanya menjangkau DOM terang (bukan
  shadow root). `fallbacks` pada target belum ada (milik recorder, P3). `extract` menerima CSS dan target role/text/label.
- Jeda tetap 150 ms setelah tiap aksi tulis memberi waktu pada popup dan navigasi yang dipicu klik untuk terlihat guard; ini konstanta
  deterministik, bukan jeda acak.
- Tes E2E (`BROWSER_AUTOMATION_E2E=1`) memakai Chromium nyata dan situs fixture lokal; CI membiarkannya skip seperti `web-browser`.

### Catatan implementasi P2
Hal yang berbeda dari, atau menambah, teks di atas. Pertanyaan terbuka di bagian 10 belum dijawab owner; P2 memakai usulan default spec dan asumsi berikut:

- Versi manifest `0.1.0-experimental.2`. Env baru: `BROWSER_AUTOMATION_SESSION_KEY`, `BROWSER_AUTOMATION_STATE_DIR`, `BROWSER_AUTOMATION_TOOL_PROFILES`; `graphrt-settings.json` ditambahkan; error kind baru `session_expired`.
- **`login` tidak menahan satu panggilan node selama menit-menit** (batas `limits.timeout_ms` 100 dtk): ia membuka jendela headed dan langsung kembali `waiting_for_login`. Login disimpan saat user **menutup jendela**, saat `timeout_seconds` (default 300, maks 900) habis, atau saat plugin berhenti. `wait_seconds` (0-60) membuat langkah menunggu dan mengembalikan `{saved, cookies, domains}`. Tombol "Selesai" di Desktop belum ada; `login.yaml` memakai `human-input` lalu `session_status`. Hanya satu jendela login pada satu waktu.
- Jendela login tidak membaca halaman sama sekali (tanpa live view, screenshot, atau skrip dalam halaman); satu-satunya yang diambil adalah `storageState` saat jendela ditutup. Salinan cadangan di memori diambil setelah tiap navigasi, kalau-kalau browser mati mendadak. Jendela baru yang dibuka halaman (popup "masuk dengan ...") ditutup, jadi halaman masuk harus berada di host yang di-allowlist.
- **Format file**: `<profil>.profile` = `BAP1` + nonce 12 byte + tag 16 byte + JSON terenkripsi; nama profil menjadi associated data. Isi: `storageState`, `allowed_domains` saat login, URL login (host + path, tanpa query) untuk heuristik `session_expired`, `saved_at`. Batas 8 MB. Q5 (usulan default): `storageState`, bukan direktori profil Chromium.
- **Ikatan domain** (4.1) berlaku juga di dalam sesi: allowlist sesi berprofil = allowlist sekarang **irisan** domain saat login (navigasi, frame, `wss:`). Kunci tidak ada, bukan 32 byte base64, atau salah: `setup_required` / `browser_error` tanpa pernah mengutip kunci atau isi.
- **robots.txt (Q2, usulan default):** diperiksa pada sesi tanpa profil, tidak pada sesi berprofil dan tidak pada jendela login.
- **`session_status`** hanya membaca file (tanpa browser, tanpa menghubungi situs): `looks_logged_in` = ada cookie yang belum kedaluwarsa; hanya `open` yang tahu apakah situs masih menerimanya. **Lebih ketat dari spec:** sebagai tool, `session_status` juga hanya untuk profil di `BROWSER_AUTOMATION_TOOL_PROFILES` (hasilnya menyebut situs tempat user login). `open` ditandai tool effect `read` **dan** `write`.
- `session_expired`: terdeteksi saat `open` (redirect ke path login yang tercatat, atau field password terlihat); sesi diakhiri, file tidak ditimpa, lock dilepas. `close` hanya menulis cookie kembali bila halaman tidak menampilkan form login dan login belum kedaluwarsa; sesi yang berakhir sendiri (idle, batas) tidak menyimpan apa pun. `save_profile: false` mematikan penyimpanan.
- Tes: fixture situs dengan login palsu (`/login`, `/account`, `/rotate`, `/logout`, kedaluwarsa sisi server), E2E Chromium nyata (`test/e2e-profiles.test.mjs`) termasuk tes sentinel yang mencari password, nilai cookie, localStorage dan kunci di hasil, error, log, file audit, nama file, dan isi file profil. Jendela login di CI memakai Chromium headless sebagai pengganti (tidak ada layar); jendela headed sungguhan belum dicoba di CI. Deklarasi sandbox tetap P5 (Q7).

### Catatan implementasi P3
Hal yang berbeda dari, atau menambah, teks di atas. Pertanyaan terbuka bagian 10 belum dijawab owner; P3 memakai usulan default spec dan asumsi berikut:

- Versi manifest `0.1.0-experimental.3`. Env baru: `BROWSER_AUTOMATION_RECORDINGS_DIR` (folder mode 700, file mode 600, nama baru tiap rekaman). Op baru, semuanya **node only**: `record_start` (`name`, `url`, `profile?`), `record_status` (`recording`), `record_stop` (`recording`, `sensitive_steps?`). Tidak ada error kind baru. `record.yaml` adalah workflow bawaan: `start` → `record_start` → `human-input` → `record_stop` → `answer`.
- **Q9 terjawab:** skema `start` graphrt memakai `variables: [{variable, type, label, required, default, max_length}]` (bukan `inputs`), dan tipe `secret` ada untuk nilai rahasia. Contoh 5.5 sudah diperbarui; golden file lolos `graphrt validate` (diuji otomatis bila CLI ada).
- **Temuan di sisi host:** untuk string ber-template di dalam objek bersarang graphrt mengirim nilai yang sudah dirender **dan** saudara `<kunci>_raw` berisi teks template (`{ has_text: "Laporan Q4", has_text_raw: "{{#start.q#}}" }`). Validator target P1 menolak kunci tak dikenal, jadi target ber-template (termasuk `within.has_text` yang dihasilkan recorder) akan ditolak. Diperbaiki: kunci `<kunci>_raw` diabaikan di `target`, `fallbacks`, `frame` dan `extract.fields` (tes memakai graphrt asli).
- **Target:** kunci baru `has_text` (hanya bersama `role` atau `css`; `locator.filter({hasText})`, tidak peka huruf besar) karena baris tabel dan kartu tidak punya nama aksesibel sendiri dan `role` + `text` sebagai dua kunci utama ditolak aturan 3.3. Contoh 3.3 dengan `within` sejajar `target` tidak berlaku: `within` ada **di dalam** `target`. `fallbacks` (maks. 2) sekarang ada di `click`, `type`, `press`, `select` dan `wait_for`: dipakai hanya bila target utama cocok **nol** elemen (satu detik per fallback setelah target utama menunggu habis), tidak pernah untuk target ambigu, dan hasilnya membawa `used_fallback` (1 atau 2).
- **Tangkap:** satu skrip di isolated world (CDP `Page.addScriptToEvaluateOnNewDocument` dengan `worldName`; binding `Runtime.addBinding` dengan `executionContextName`, jadi hanya dunia itu yang bisa memanggilnya). Hanya event `isTrusted`; halaman hostile (event palsu, `.click()` sendiri, mencari binding) diuji. Pesan diterima hanya dari konteks isolated recorder dengan nonce yang benar, lalu dibatasi ukuran dan bentuknya. Hanya frame utama: aksi di dalam iframe tidak direkam (peringatan).
- **Selector (5.4):** semua kandidat dihitung di halaman saat event terjadi (jumlah elemen yang cocok, dengan cara yang sama seperti locator plugin), peringkat: test id, role+name (`exact: true`), label, placeholder/`name`, id stabil, teks pendek eksak (teks berangka/tanggal diturunkan), CSS atribut, CSS struktural (ditandai `# rapuh: periksa manual` dan masuk `warnings`). Konteks baris/kartu berulang memakai `within: { role: row|listitem|article, has_text }` dengan potongan teks yang unik di antara saudara; bila teks itu sama persis dengan nilai yang diketik, ia ikut menjadi template input. Kandidat terpilih diperiksa sekali lagi dengan locator Playwright selama halaman masih yang dipakai user (hanya "lebih dari satu" yang menggugurkan, karena "nol" berarti klik sedang memuat halaman berikutnya). **Belum:** perbandingan id pada dua kali muat di tab tersembunyi (di spec "bila memungkinkan").
- **Nilai (5.3 dan Q8, usulan default):** field sensitif tidak dibaca nilainya sama sekali, bahkan panjangnya tidak dilaporkan (lebih ketat dari spec, yang membolehkan panjang). Form dengan field password yang terlihat tidak direkam sama sekali (klik, ketikan, Enter di dalamnya), diganti komentar `# login: pakai profil "<nama>"` dan satu peringatan. `record_status` menampilkan nilai non-sensitif sebagai panjang + 3 karakter pertama; nilai non-sensitif menjadi `default` input `start`. Tombol "Sensitif" langsung di panel belum ada op-nya: `record_stop` menerima `sensitive_steps` (nomor langkah seperti di `record_status`) sebagai gantinya, dan nilai itu dibuang. Teks ketikan yang berisi sintaks template tidak dijadikan default (jadi `secret`). Query string dan fragment dibuang dari semua URL rekaman (bisa memuat token), dengan peringatan.
- **Langkah (5.2):** klik yang hanya memfokuskan field, mencentang kotak, atau membuka drop-down bukan langkah (ketikan dan event `change` yang membawa maknanya); klik identik berurutan dalam 600 ms jadi satu; pilihan terakhir di field yang sama menang; field yang diketik lalu dikosongkan tidak direkam (peringatan). Navigasi akibat aksi dalam 4 detik tidak jadi langkah dan menambah `wait_for` sebelum langkah berikutnya yang punya target; navigasi buatan user (alamat diketik, back, forward; dikenali dari `transitionType` riwayat navigasi Chromium) menjadi `close` + `open` baru karena tidak ada op navigasi, dan langkah sesudahnya memakai sesi baru (`open_2`). Tidak ada `jeda`/`lanjut` (status hanya `recording` atau `stopped`): tombolnya milik Desktop. Dialog ditutup otomatis seperti di sesi; popup ditutup dan dicatat; rekaman tidak menyimpan cookie kembali ke profil.
- **Pengaman:** satu rekaman pada satu waktu; 30 menit atau 500 langkah, lalu rekaman berhenti dan `record_stop` tetap mengembalikan hasilnya; menutup jendela juga mengakhiri rekaman; rate limit 429 mengakhirinya; CAPTCHA tidak diselesaikan tapi dicatat sebagai peringatan. Log aksi: `record_start`, `record_stop` dan satu baris `record_<jenis>` per langkah dengan jenis target dan, untuk ketikan, hanya `text_length`.
- **Tes:** unit (peringkat selector, mesin langkah, emitter YAML dengan golden file dan serangan injeksi nama, `has_text`, `fallbacks`, kunci `_raw`); E2E Chromium nyata (`test/e2e-recorder.test.mjs`): rekam alur dashboard dengan input mouse/keyboard asli, cocok golden `test/golden/e2e-board.yaml` dan `graphrt validate`, replay pada varian A dan B (id acak, class berubah, baris diacak) menghasilkan hasil sama, replay pada tombol yang diganti nama gagal `not_found` tanpa mengklik elemen lain, halaman hostile tidak masuk rekaman, tes sentinel (OTP, kartu, nilai yang ditandai, password dan user login) di YAML, log, file audit, hasil, nama file, batas langkah/waktu, jendela ditutup. Replay memakai pelari mini di dalam proses (graphrt CLI tidak bisa menjangkau fixture loopback karena bukan host publik). Jendela rekam di CI memakai Chromium headless sebagai pengganti; satu jalan headed sungguhan dijalankan di bawah Xvfb di mesin pengembang.
- **Q6, yang harus disediakan graphrt Desktop (belum dikerjakan, repo `graphrt-builder-desktop` tidak disentuh):** (1) memanggil op node-only plugin (`record_start`, `record_status`, `record_stop`) dari tombol UI, atau menjalankan `record.yaml` sambil memanggil `record_status` dari luar; rekaman hidup di memori **proses plugin yang sama**, jadi proses itu harus tetap hidup di antara panggilan; (2) memberi `BROWSER_AUTOMATION_ALLOWED_DOMAINS` per rekaman (dialog: host URL dikonfirmasi user) tanpa mengubah setelan global, atau memakai setelan yang sudah ada; (3) polling `record_status` kira-kira tiap detik: `steps[]` (`n`, `op`, `description`), `inputs[]`, `warnings[]`, `state`; (4) panel review: hasil akhir ada di `record_stop.data.workflow` (teks YAML) dan `inputs`/`warnings`; menandai field sensitif sesudahnya dikirim sebagai `sensitive_steps` pada `record_stop` (menandai saat merekam butuh op baru, mis. `record_mark_sensitive`, yang sengaja belum dibuat); (5) tombol Jeda/Lanjut dan "Coba jalankan" berhighlight butuh op atau opsi baru di plugin (`record_pause`, `highlight`), tidak ada di P3; (6) layar headed: mesin yang menjalankan plugin harus punya layar. Plugin tidak menulis `recorder.<id>.json` ke `GRAPHRT_LIVE_VIEW_DIR`: polling `record_status` sudah cukup bila (1) bisa.

### Catatan implementasi P5
Hal yang berbeda dari, atau menambah, teks di atas. Pertanyaan terbuka bagian 10 belum dijawab owner (Q10 dan Q11 sengaja tidak diputuskan di sini); P5 memakai usulan default spec dan asumsi berikut:

- Versi manifest `0.1.0-experimental.4`. Op baru, node only: `record_pause` dan `record_resume`. `open` mendapat `headed` dan `highlight` (juga node only: tool agent yang memakainya `permission_denied`). Tidak ada error kind baru. Tidak ada fitur anti-deteksi dan tidak ada apa pun yang khusus satu situs.
- **Jeda sungguhan (5.6, "Jeda/Lanjut").** `record_pause` mengambil dulu field yang sedang diketik (supaya separuh ketikan jatuh di sisi sebelum jeda), lalu status menjadi `paused`: apa pun yang dilakukan sesudahnya tidak jadi langkah, peringatan, atau nilai yang dibaca plugin. `record_resume` mengambil (dan membuang) field yang masih fokus sejak jeda, supaya teks yang diketik saat jeda tidak keluar saat `record_stop` (tes mutasi: tanpa langkah itu teks sentinel bocor). Bila halaman saat lanjut bukan halaman saat jeda, ada langkah `open` baru (`close` + `open`, seperti URL yang diketik tangan) dan satu peringatan; login yang dilakukan saat jeda tidak ikut (pakai profil). Batas 30 menit tetap berjalan saat jeda. Jeda ganda dan lanjut ganda tidak mengubah apa pun; sesudah rekaman berakhir keduanya `invalid_input`. Desktop tidak perlu lagi menghitung rentang langkah sendiri (asumsi 2 di PR 528).
- **Coba jalankan headed dengan sorotan (5.6 butir 5).** `open` dengan `headed: true` membuka sesi di jendela Chromium **terlihat** miliknya sendiri (bukan browser headless bersama), dibatasi persis seperti sesi biasa (allowlist, egress proxy, batas, popup ditutup; menutup jendela mengakhiri sesi). Tanpa layar: `setup_required` dengan pesan jelas. `highlight: true` membingkai elemen yang akan dikenai `click`, `type`, `press`, `select` selama **400 ms tetap** (konstanta deterministik, bukan jeda acak; 6.5 tetap berlaku). Bingkai digambar Playwright sebagai elemen overlay di halaman, jadi halaman bisa tahu bingkai itu ada (bukan CDP Overlay, yang tidak bisa menyorot elemen dari locator Playwright); karena itu hanya untuk coba-jalankan yang ditonton. Log aksi mencatat `headed` dan `highlight` bila menyala.
- **Sandbox (Q7, usulan default: "fs/exec saja", diuji; hasilnya: tidak dideklarasikan di manifest).** Diukur dengan graphrt 0.17.0, `--plugin-sandbox enforce`, Linux 7.0: (a) Chromium headless **jalan** terkurung dengan `fs.read: [/proc, /sys]`, `fs.write` hanya folder yang diberikan, dan `exec` ke folder Chromium; tanpa `/proc` atau `/sys` Chromium mati; (b) `exec` harus berupa **path absolut** (path relatif dihitung dari cwd graphrt, bukan folder plugin; `exec: true` tidak cukup; variabel `${...}` tidak diterima), jadi manifest statis tidak bisa menamai Chromium milik pengguna: Chromium harus dipasang di dalam folder plugin (`PLAYWRIGHT_BROWSERS_PATH=0`, plugin memakainya otomatis), dan operator mengisi path absolut itu; (c) **jendela headed gagal** begitu ada deklarasi (X11 tidak terjangkau), padahal graphrt `warn` (default) juga mengurung plugin yang mendeklarasikan sesuatu: deklarasi di manifest akan mematikan `login`, `record_*` dan `headed` bagi semua pengguna Linux, termasuk perekam di Desktop; (d) `domains` tidak bisa dideklarasikan (allowlist milik pengguna). Jadi manifest **tidak** mendeklarasikan sandbox (`enforce` menolaknya, `warn` menjalankannya seperti sebelumnya); yang dikirim adalah `sandbox-profile.json` (deklarasi yang diuji), grant folder `GRAPHRT_PLUGIN_BROWSER_AUTOMATION__{STATE,SCREENSHOT,RECORDINGS}_DIR` (dibaca bila variabel foldernya sendiri kosong) dan bagian README. `test/sandbox.test.mjs` menjalankan workflow nyata lewat graphrt nyata dengan profil itu (open, tunggu, ketik, klik, screenshot, close; screenshot hanya masuk ke folder yang diberikan; folder lain `EACCES`) dan memastikan manifest apa adanya ditolak `enforce`.
- **Pengerasan.** Folder yang tidak bisa ditulis (screenshot, profil, rekaman) kini `browser_error` yang menyebut folder dan variabel grant (bukan `plugin_exception` mentah yang mengutip nama file); `record_stop` yang gagal menyimpan file tetap mengembalikan workflow dengan peringatan (dulu melempar dan rekaman hilang bagi pemanggil). Suite hostile baru (`test/e2e-hostile.test.mjs`): loop `window.open` (dibatasi batas navigasi), meta refresh dan form yang menunjuk host lain, `beforeunload`, tautan `data:`/`file:`/`blob:`/`ftp:`, halaman 6.000 elemen dan judul raksasa, shadow root tertutup, halaman yang menyuruh agent, `window.close()`, body yang tak pernah selesai, loop redirect, spam `pushState`; tidak satu pun menemukan celah di plugin (host lain 0 hit), hanya dua perbaikan di atas.
- **Perekam: urutan klik dan navigasi.** Klik dilaporkan halaman dan navigasi dilaporkan browser lewat dua jalur yang urutannya tidak dijamin; satu tes P3 (`a click that loads another page ...`) gagal sekali di runner CI yang lambat karena `wait_for` hilang. Navigasi tanpa aksi sebelumnya kini dianggap akibat klik yang dicatat dalam 300 ms sesudahnya, dan riwayat navigasi yang gagal dibaca dicoba sekali lagi lalu diberi peringatan (dulu dibuang diam-diam). Penyebab pastinya tidak bisa direproduksi lokal (12 putaran di bawah beban CPU), jadi ini perbaikan berdasarkan hipotesis; tesnya tetap yang lama.
- **`DISPLAY` di Linux (temuan).** graphrt hanya meneruskan ke proses plugin variabel yang ada di `permissions.env` manifestnya; tanpa `DISPLAY`, jendela `login`, `record_start` dan `open` headed gagal dengan "no display" meskipun graphrt berjalan di desktop (direproduksi dengan graphrt 0.17.0 di bawah Xvfb: gagal tanpa, berhasil dengan). Manifest plugin ini sekarang mendaftarkan `DISPLAY`, `WAYLAND_DISPLAY` dan `XAUTHORITY`. Plugin lain tidak diubah: `whatsapp-web` (jendela login headed) tidak mendaftarkannya sehingga kemungkinan kena hal yang sama.
- **Tes dan CI.** Suite E2E (Chromium nyata, jendela headed di bawah Xvfb, tes sandbox dengan graphrt 0.17.0) dijalankan lokal: `BROWSER_AUTOMATION_E2E=1 BROWSER_AUTOMATION_SANDBOX_GRAPHRT=<graphrt> xvfb-run -a node --test --test-concurrency=1 test/*.test.mjs`. Job CI `browser-automation (real Chromium)` (Chromium di dalam folder plugin, graphrt resmi dengan sha256 dipin, `needs` di `ci-ok`) ada di PR terpisah karena mengubah `.github/workflows/ci.yml` yang butuh code owner.
- **Tidak dikerjakan di P5, sengaja.** Rilis `0.1.0` dan pendaftaran ke katalog publik/marketplace (Q10, Q11: keputusan owner; lihat deskripsi PR), cek live manual 8.5 (tidak ada situs nyata di tugas ini), `record_mark_sensitive` (tombol "Sensitif" langsung; Desktop memakai `sensitive_steps`), perbandingan id di dua kali muat (5.4).

Risiko estimasi: (a) integrasi host di P4 (Q6) paling tidak pasti; (b) selector engine recorder ketahanannya baru
terbukti di situs nyata yang beragam, bukan hanya fixture; (c) sandbox dengan `domains` dinamis (Q7).

## 10. Pertanyaan terbuka untuk owner

1. **Nama dan cakupan.** Setuju nama `browser-automation` dan plugin terpisah (keputusan di [2](#2-keputusan-plugin-baru-web-browser-tidak-diubah))?
   Setuju P0 menyentuh `web-browser` (bump versi, tanpa perubahan perilaku) demi satu sumber kode jaringan?
2. **robots.txt untuk sesi berprofil.** Usulan: diperiksa pada sesi tanpa profil, tidak pada sesi login. Setuju, atau
   mau selalu diperiksa (lebih aman, tapi banyak dashboard internal tidak punya/menolak semua)?
3. **Host privat/intranet.** `web-browser` menolak selamanya. Contoh "dashboard tugas berbasis login" owner mungkin
   ada di intranet atau VPN. Usulan v1: tetap ditolak. Kalau perlu, opsi terpisah (`..._ALLOW_PRIVATE_HOSTS`, node only,
   hanya host persis di allowlist, bukan rentang) di fase berikutnya, dengan risiko SSRF yang harus dinilai ulang.
4. **Sub-resource.** Boleh ke host publik mana pun (usulan, dashboard butuh CDN) atau default ke allowlist saja?
5. **Profil sebagai `storageState`.** Cukup untuk dashboard owner? Situs yang memakai IndexedDB/service worker untuk
   sesi tidak jalan. Alternatif: direktori profil Chromium penuh seperti `whatsapp-web` (lebih kompatibel, tapi
   tidak bisa dienkripsi sebagai satu blob dan lebih sulit diaudit).
6. **Hook di Desktop/host.** Bisakah Desktop memanggil op node-only plugin dari tombol UI dan memanggil
   `record_status` berkala? Kalau belum, apakah `GRAPHRT_LIVE_VIEW_DIR` boleh diperluas (file `recorder.<id>.json`)
   atau perlu API baru? Siapa pemilik pekerjaan di `graphrt-builder-desktop`?
7. **Sandbox.** `permissions.domains` bersifat statis di manifest, sedangkan allowlist ditentukan user. Pilihan:
   tanpa `domains` (seperti `web-browser` sekarang), atau `fs`/`exec` saja, atau mekanisme domain dinamis dari host.
   Perlu pandangan owner soal `--plugin-sandbox enforce` untuk plugin ini.
8. **Seberapa ketat nilai yang tampil di `record_status`.** Panjang saja, atau panjang + awalan? Juga: apakah
   semua nilai ketik non-sensitif tetap boleh dijadikan default input workflow (usulan), atau nilai tidak pernah
   disimpan sama sekali dan selalu ditanya saat run?
9. **Skema workflow.** Bentuk `start.inputs` pada contoh 5.5 harus dicocokkan dengan skema graphrt sebenarnya
   (`graphrt validate`). Ada contoh canonical yang harus diikuti recorder?
10. **Siapa pengguna awal dan situs apa.** Untuk menilai ToS (medium vs high) dan menentukan situs uji live: situs
    owner mana yang jadi target pertama, dan apakah syarat layanannya mengizinkan otomasi? Plugin sebaiknya tidak
    dirilis ke katalog publik sebelum satu situs nyata diverifikasi.
11. **Katalog dan marketplace.** Plugin experimental dengan `tos_risk: medium` masuk katalog publik, atau hanya
    di-install dari folder dulu?
12. **Anti-evasion sebagai kebijakan.** Konfirmasi daftar 6.5 sebagai aturan tetap (juga untuk kontributor
    komunitas), supaya permintaan "tambah jitter/stealth" nanti punya jawaban baku.
