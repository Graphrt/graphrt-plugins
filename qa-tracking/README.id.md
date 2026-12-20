# qa-tracking: QA event GA4 untuk web, dari tracking plan di Notion

[English](README.md)

Satu workflow, [`ga4-web.yaml`](ga4-web.yaml), yang membaca tracking plan di Notion, membuka situs di browser sungguhan, melakukan apa yang tertulis di
tiap baris (buka halaman, klik, scroll elemen ke layar, swipe), membaca panggilan Google Analytics 4 yang benar-benar dikirim halaman, membandingkannya
dengan baris itu, menulis **Pass / Failed / Pending / Not implemented / Ambiguous** kembali ke Notion, lalu mengirim ringkasan ke Slack. Jalannya dengan
`graphrt run` biasa: tanpa script pembungkus dan tanpa flag tambahan.

Ini bagian **web**. Workflow mobile menambah entri platformnya sendiri nanti (lihat [Platform](#platform)).

> **Peringatan:** workflow ini menjalankan browser di situsmu. Daftarkan hanya situs milikmu atau yang boleh kamu uji (`BROWSER_AUTOMATION_ALLOWED_DOMAINS`), dan baca
> [peringatan browser-automation](../browser-automation/README.md). Klik bisa berefek di situs (pesanan, pendaftaran): pakai lingkungan uji.

## Isi
- [Menjalankan](#menjalankan)
- [Apa yang dikerjakan, tahap demi tahap](#apa-yang-dikerjakan-tahap-demi-tahap)
- [Database Notion](#database-notion)
- [Trigger dan aturan](#trigger-dan-aturan)
- [Verdict](#verdict)
- [Biaya: berapa panggilan model](#biaya-berapa-panggilan-model)
- [Keamanan](#keamanan)
- [Platform](#platform)
- [Test](#test)
- [Celah yang diketahui](#celah-yang-diketahui)

## Menjalankan

Butuh graphrt 0.13 atau lebih baru (diuji dengan 0.18.0), dan plugin ini terpasang atau ada di `--plugins`: `notion-api`, `slack`, `state-store`, `browser-automation`
(`browser-automation` `0.1.0-experimental.11` atau lebih baru, yang menambah `goto`, `scroll`, `drag`; `notion-api` `1.1.0-beta.2` atau lebih baru, yang mengunggah file dan membuang kunci `_raw` graphrt dari `values`). Chromium untuk browser-automation: lihat README-nya.

```sh
export NOTION_TOKEN=ntn_...                 # integration dibagikan ke database
export SLACK_BOT_TOKEN=xoxb-...             # chat:write di channel
export OPENAI_API_KEY=sk-...                # model kecil; lihat "Biaya"
export BROWSER_AUTOMATION_ALLOWED_DOMAINS=shop.example.com
mkdir -p shots                              # harus sudah ada sebelum run: izin sandbox untuk membacanya dibuat saat notion-api mulai
export BROWSER_AUTOMATION_SCREENSHOT_DIR=$PWD/shots
export NOTION_API_UPLOAD_DIR=$PWD/shots     # folder yang sama: notion-api mengunggah screenshot dari sini
export GRAPHRT_PLUGIN_NOTION_API__UPLOAD_DIR=$PWD/shots   # hanya perlu bila graphrt menjalankan plugin di sandbox
export STATE_STORE_DIR=$PWD/state
graphrt run qa-tracking/ga4-web.yaml --plugins . \
  --input database_id=<id atau URL database Notion> \
  --input base_url=https://shop.example.com \
  --input slack_channel='#qa-tracking'
```

| Input | Arti |
|-------|------|
| `database_id` | Database Notion (atau URL-nya) berisi tracking plan. Harus punya satu data source. |
| `base_url` | Situs yang diuji. Browser hanya pergi ke path di situs ini: model tidak pernah memilih alamat. |
| `slack_channel` | Tujuan ringkasan. |
| `page_size` | *(opsional)* Jumlah baris per halaman Notion, 1 sampai 100 (default 100). Workflow membaca halaman demi halaman; nilai kecil hanya berguna di test. |
| `analytics_host` | *(opsional)* Host collect GA4 yang direkam, default `*.google-analytics.com`. Isi domainmu sendiri bila memakai server-side tagging. |
| `profile` | *(opsional)* Login tersimpan (`browser-automation.login`, dibuat sekali secara manual) untuk situs yang butuh login. |

**Baris Ambiguous menunggu manusia.** Setelah semua baris lain selesai diuji dan ditulis ke Notion, run berhenti di langkah `human-input` untuk tiap baris
Ambiguous dan menulis snapshot. graphrt mencetak baris persis untuk melanjutkan:

```sh
graphrt run qa-tracking/ga4-web.yaml --plugins . --input ... --resume snapshot.json \
  --resume-input 'humans[0]/ask={"action":"pass","values":{"note":"dicek manual"}}'
```

`action` berisi `pass`, `failed`, `pending` atau `not_implemented`. Ulangi untuk tiap jeda; ringkasan Slack dikirim setelah jeda terakhir.

## Apa yang dikerjakan, tahap demi tahap

| Tahap | Node | Yang terjadi |
|-------|------|--------------|
| **M1** Trigger, sync Notion | `paging` (`loop`), `query` (`notion-api.query_database`) | Baris dengan `Status` Done dan `Testing Result` kosong atau Failed. Loop meminta halaman berikutnya dengan cursor dari Notion sampai habis (paling banyak 20 halaman, 2000 baris pada 100 per halaman). |
| M1 Normalize, lint, filter, planner | `plan` (code) | Membaca semua kolom jadi teks biasa, **me-lint snippet web** (kurung atau kutip tidak berpasangan, placeholder, tidak ada pemanggilan analytics, nama event beda dengan kolom `Event`): snippet rusak jadi job Ambiguous yang tidak memakai model dan tidak membuka browser. Membuang Hold dan baris belum Done sekali lagi (planner tidak percaya begitu saja pada filter), membuat **satu job per baris per platform**. |
| M1 Lewati yang sudah lulus | `seen` (`state-store.filter_unseen`), `pick` | ID job = id halaman, platform, dan hash snippet, event, params, notes, trigger. Job yang pernah Pass dengan isi sama tidak diuji lagi, walau Notion masih menampilkan hasil kosong (tulis yang gagal). Ubah snippet, job diuji lagi. |
| **M2** Context Builder | `ctx` (`parameter-extractor`), `spec` (code) | Satu panggilan model kecil membaca baris dan mengisi **Expected Spec**: event, trigger, elemen, path halaman, berapa kali, event mana yang harus lebih dulu, dan aturan tiap parameter. Spec lalu diperiksa kode (trigger tak dikenal, elemen kosong, path yang bukan path situs, aturan tak dikenal jadi `unclear`). |
| M2 Routing | `route` (`if-else`) | `onLoad`, `onClick`, `onElementVisible`, `onSwipe`; selain itu Ambiguous. |
| **M3** Web | `open`, `wait_for`, `network_log`, aksi, `wait_for`, `network_log`, `screenshot`, `close` | `open` merekam host GA4 dan situsnya sendiri (`capture_network`), dengan `profile` tersimpan bila diberikan. Posisi log diambil sebelum aksi, jadi yang terbaca hanya akibat trigger (untuk `onLoad` dibaca dari awal). Aksinya `click`, `scroll` atau `drag`. Timeout menunggu event bukan verdict: log tetap dibaca. |
| **M4** Comparator | `compare` (code) | Aturan di kode: `equals`, `present`, `null`, `array`, `index`, `regex`; berapa kali event terkirim (kirim ganda); urutan terhadap event lain. Hanya aturan yang tak bisa diputuskan kode yang ke model (`judge`). |
| M4 Verdict | `pick_verdict` | Satu dari lima [verdict](#verdict). |
| **M5** Penulis Notion | `write`, `upload`, `attach`, `mark_pass` | `Testing Result` dan `Test Note` (yang terlihat, yang salah, parameter yang terkirim), lalu screenshot: `notion-api.upload_file` dan `attach_file` menambahkannya ke halaman sebagai gambar. Job yang tidak sampai ke halaman tidak punya screenshot. Unggahan yang gagal tidak mengubah verdict; ringkasan mencantumkannya. Pass diingat di state store **setelah** Notion menerima tulisannya. Menguji baris lagi menambah screenshot lain di akhir halamannya. |
| M5 Ambiguous | `humans` (`human-input`) | Setelah semuanya, satu pertanyaan per baris Ambiguous; jawaban dan screenshot-nya ditulis ke Notion. |
| M5 Slack | `summary`, `slack` | Jumlah per verdict, apa yang dilewati dan kenapa, jumlah panggilan model dan token, dan daftar singkat baris Failed dan Not implemented. |

Browser ditutup **sebelum** perbandingan dan sebelum pertanyaan apa pun, karena jeda mengakhiri proses plugin (dan semua sesi yang terbuka).

## Database Notion

| Kolom | Tipe | Dipakai untuk |
|-------|------|---------------|
| `Component` | title | Konteks untuk model dan daftar di Slack. |
| `Trigger` | select atau teks | Apa yang memicu event ("On click", "On load", "On swipe"...). |
| `Event` | teks | Nama event GA4. Menang atas model dan snippet. |
| `Params` | teks | Parameter dan nilai yang diharapkan, dengan bahasa tim sendiri. |
| `Notes` | teks | Aturan dalam kata: "coupon harus null", "cek dobel", "begin_checkout lebih dulu", "index = urutan banner". |
| `Dev/Test Note` | teks | Apa pun yang ditulis developer atau tester; dikirim ke model. |
| `Snippet Web` | teks | Kode yang dipasang developer di situs. Kosong berarti baris itu bukan job web. |
| `Status` | **status** | Hanya `Done` yang diuji; `Hold` dilewati. |
| `Testing Result` | **select** | Ditulis workflow. Kosong atau `Failed` diuji; nilai lain dibiarkan (kosongkan untuk uji ulang). |
| `Test Note` | teks | Ditulis workflow. |

Nama kolom ada di satu objek di awal node `plan` (`COLUMNS`, `PLATFORMS`); ubah di sana untuk database lain. Filter di `query` mengasumsikan tipe yang
dicetak tebal; kalau `Status`-mu bertipe select, ubah satu baris itu.

## Trigger dan aturan

| Trigger | Workflow melakukan | Log dibaca |
|---------|--------------------|------------|
| `onLoad` | tidak ada: halaman sudah dibuka | dari awal sesi |
| `onClick` | `click` pada elemen | setelah klik |
| `onElementVisible` | `scroll` elemen ke layar | setelah scroll |
| `onSwipe` | `drag` elemen 300 px ke kiri | setelah drag |

Elemen dicari dari teks yang terlihat, lalu label (termasuk `aria-label`), lalu nama aksesibilitasnya. Tulis di `Notes` apa yang dilihat orang, bukan selector CSS.

| Aturan | Lulus bila |
|--------|-----------|
| `equals` | nilainya teks yang sama, atau angka yang sama |
| `present` | parameter terkirim dengan nilai |
| `null` | parameter **tidak** terkirim, atau kosong |
| `array` | untuk `items`: minimal satu item terkirim; untuk parameter lain: daftar JSON atau daftar dipisah koma |
| `index` | bilangan bulat (dan persis yang disebut, bila baris menyebutnya) |
| `regex` | nilai cocok dengan pola |
| `unclear` | diputuskan model juri, atau manusia (lihat [Verdict](#verdict)) |

Nilai yang sengaja disamarkan plugin browser (kupon, alamat e-mail: `[disembunyikan]`) tidak bisa dibandingkan. `present` aman, `null` gagal (ada nilai terkirim), selebihnya
jadi `unclear`.

## Verdict

| Verdict | Arti | Ditulis ke Notion |
|---------|------|-------------------|
| **Pass** | Event datang sebanyak yang benar, urutan benar, dan semua aturan terpenuhi. | ya, dan diingat di state store |
| **Failed** | Event datang tapi ada aturan yang dilanggar, terkirim dua kali, atau urutan salah. Catatan memuat tiap masalah dan parameter yang terkirim. | ya |
| **Not implemented** | Trigger dijalankan dan event tidak pernah datang. Catatan menyebut event apa yang datang. | ya |
| **Pending** | Belum bisa diuji: halaman tidak terbuka (situs, login), elemen tidak ada di halaman, atau request event diblokir. Uji lagi nanti. | ya |
| **Ambiguous** | Baris tidak bisa dinilai tanpa manusia: snippet rusak, trigger atau elemen tidak jelas, aturan yang tak bisa diputuskan model juri, nilai yang disamarkan plugin. | **tidak**, sampai manusia menjawab |

## Biaya: berapa panggilan model

- **Paling banyak satu panggilan per baris yang diuji** (Context Builder), model kecil dengan temperature 0 (`gpt-4o-mini`; ubah `model` di `ctx` dan `judge`, atau pakai `graphrt run --model provider/name`).
- **Panggilan kedua hanya bila aturan tak bisa memutuskan** (`judge`): aturan yang ditandai `unclear` oleh Context Builder, regex yang tak bisa dikompilasi, nilai yang disamarkan.
- **Tanpa panggilan** untuk baris dengan snippet rusak, baris Hold dan belum Done, baris yang sudah punya hasil, job yang sudah Pass, dan run tanpa apa pun untuk diuji.
- Sel panjang dipotong di 1500 karakter sebelum sampai ke model.
- Ringkasan Slack mencetak jumlah panggilan model dan token dalam run itu.

Pada test end-to-end (13 job: 12 sampai ke model, satu snippet rusak) model dipanggil 14 kali: 12 panggilan Context Builder dan 2 panggilan juri. Tidak ada panggilan setelah manusia menjawab.

## Keamanan

- Browser hanya boleh mengunjungi host di `BROWSER_AUTOMATION_ALLOWED_DOMAINS`, hanya host publik, dan mematuhi robots.txt untuk sesi anonim. Alamatnya `base_url` ditambah path; model hanya menulis path, dan path yang bukan path biasa menjadi `/`.
- Teks dan HTML halaman tidak pernah sampai ke model. Juri hanya melihat kata-kata aturan yang tidak jelas dan nilai parameter yang teramati (sudah disamarkan plugin), dan diberi tahu bahwa itu data, bukan perintah.
- Kredensial hanya dari variabel lingkungan dan tidak pernah muncul di workflow, output, atau pesan Slack.
- Pass yang keliru adalah hasil terburuk, jadi setiap keraguan menjadi Ambiguous (manusia), bukan tebakan.
- Yang ditulis ke Notion hanya `Testing Result` dan `Test Note`.

## Platform

`plan` punya satu entri, `PLATFORMS = [{ id: "web", snippet: "Snippet Web" }]`. Baris dengan beberapa kolom snippet menjadi beberapa job (satu per platform yang punya snippet).
Workflow mobile memakai database Notion, filter, Expected Spec, dan verdict yang sama, dan menambah entri platform serta M3-nya sendiri.

## Test

```sh
node --test qa-tracking/test/*.test.mjs                  # test unit dan struktur: tanpa graphrt, browser, atau jaringan (ini jalan di CI)
BROWSER_AUTOMATION_E2E=1 QA_TRACKING_GRAPHRT=/path/ke/graphrt node --test qa-tracking/test/e2e.test.mjs
BROWSER_AUTOMATION_E2E=1 QA_TRACKING_GRAPHRT=... QA_TRACKING_LIVE_URL=https://situsmu node --test qa-tracking/test/live.test.mjs
```

- **Unit dan struktur** (`plan`, `spec`, `compare`, `summary`, `structure`): logika tiap node code, dijalankan pada objek biasa yang diambil dari file workflow; janji file itu (dua node model, model kecil, Notion hanya ditulis untuk verdict yang sudah diputuskan, browser ditutup sebelum jeda, tanpa rahasia).
- **End to end** (`e2e.test.mjs`; workflow [`qa-tracking-e2e.yml`](../.github/workflows/qa-tracking-e2e.yml) menjalankannya pada pull request yang menyentuh plugin ini, tiap Senin, dan manual, dengan graphrt 0.18.0 yang dicek sha256-nya dan Chromium yang dipasang di job; bukan bagian dari `ci-ok` yang wajib): graphrt sungguhan dan Chromium sungguhan melawan Notion (yang mengevaluasi filter, membagi hasil per halaman, dan menerima unggahan file), Slack, model kompatibel OpenAI, toko, dan endpoint collect GA4 tiruan, semuanya di mesin itu. 17 baris dibaca tiga halaman, satu run penuh dengan tiga jeda dan sepuluh screenshot terunggah; run kedua saat Notion "lupa" tulisannya (state store melewati yang sudah lulus); run tanpa apa pun untuk diuji; unggahan yang gagal; database lebih besar dari 20 halaman.
- **Live** (`live.test.mjs`): plugin sungguhan dan situs milikmu, dengan Notion, Slack, dan model tetap tiruan (tanpa biaya). Dijalankan 2026-12-16 ke `https://catalystlabs.id` (di-allowlist untuk run itu): `page_view` GA4 sungguhan terbaca, baris itu Pass, satu panggilan model tiruan.

Layanan tiruan menggantikan yang asli lewat file entri dua baris di **salinan** tiap plugin (`test/harness.mjs`), seperti test sandbox browser-automation; file workflow dan kode plugin adalah yang asli.

## Celah yang diketahui

1. **Baris di luar 20 halaman** (2000 pada 100 per halaman) ditinggal untuk run berikutnya: baris yang sudah punya hasil tidak lagi cocok dengan filter, jadi menjalankan lagi mengambil baris berikutnya. Ringkasan memberi tahu bila ini terjadi.
2. **Elemen dicari dari teks, label, atau nama aksesibilitas**: workflow tidak mengubah jawaban model menjadi selector CSS. Swipe adalah drag 300 px ke kiri.
3. **Field GA4 tingkat halaman** (`page_location`, `page_title` dari parameter URL `dl` dan `dt`) tidak ada di `params` sebuah event, jadi aturan tidak bisa memeriksanya; pakai parameter gaya `ep.page_title`.
4. Tipe kolom Notion diasumsikan (`Status` bertipe status, `Testing Result` bertipe select); namanya diubah di `plan` dan di filter `query`.
5. **Folder screenshot harus sudah ada sebelum run** dan disebut oleh `NOTION_API_UPLOAD_DIR` (dan, di sandbox plugin graphrt, `GRAPHRT_PLUGIN_NOTION_API__UPLOAD_DIR`): izin membacanya dibuat saat notion-api mulai, sebelum browser-automation membuat apa pun. Tanpa itu unggahan gagal dengan `EACCES`, verdict tetap ditulis, dan ringkasan mencantumkan screenshot-nya.
6. **graphrt menambah kunci `<key>_raw` di dalam setiap map yang berisi template** (graphrt `render.rs`, `docs/plugins.md`). `notion-api` 1.1.0-beta.2 membuangnya dari `values` dan `properties`; plugin lain dengan opsi map bebas butuh hal yang sama, atau perubahan di graphrt (jangan tambah sibling di dalam map yang dideklarasikan plugin sebagai bebas).
