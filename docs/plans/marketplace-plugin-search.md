# Rencana: pencarian plugin lewat service marketplace

Status: disetujui owner dengan tiga keputusan (uji ukur Bedrock, kalimat dipadatkan ke Bedrock Singapura, log CloudFront 7 hari diterima), 2026-12-04. Uji ukur sudah jalan. Belum ada kode service, deploy, atau resource AWS.
Lampiran teknis ada di bawah garis "Lampiran". Kalimat uji dan skrip ukur ada di
[`marketplace-plugin-search/`](marketplace-plugin-search/).

## 1. Ringkasan buat owner

**Masalahnya.** Agent builder harus tahu plugin mana yang cocok sama permintaan orang. Pencocok kata (`job_match`, PR 301)
meleset kalau kata di permintaan gak ada di nama atau deskripsi plugin, dan prompt hanya memuat langkah plugin yang
namanya disebut. Saya ukur ulang di 57 kalimat yang butuh plugin: plugin yang benar ikut keluar di sekitar 4 dari 10
permintaan (`job_match`) atau 5 dari 10 (`named_by_job`), jadi model kecil jatuh ke `http-request`. Menempel seluruh
katalog bukan jawaban: 159 plugin dengan 1.907 langkah itu sekitar 124.000 token, dan naik tiap ada plugin baru.

**Usulan.** Builder bertanya ke service marketplace: "plugin apa yang cocok buat kalimat ini?". Service membalas 5 sampai 8
plugin terbaik beserta tanda tangannya (sama seperti katalog sekarang), jadi Desktop tetap memeriksa tiap hasil. Prompt
hanya memuat plugin-plugin itu dan ukurannya tetap, berapa pun jumlah plugin.

**Cara kerja.** Tiap plugin diubah jadi deretan angka ("sidik makna") sekali, di CI, saat katalog ditandatangani. Saat orang
mengetik, service mengubah kalimatnya jadi deretan angka yang sama dan mencari plugin yang paling dekat, lalu menambah
sedikit pencocokan kata supaya nama merek ("xendit", "slack") selalu menang. Tanpa database vektor terpisah: angka
disimpan di S3 dan dibaca Lambda yang sudah ada, jadi biaya mendekati nol dan service mati sendiri kalau gak dipakai.

**Hasil uji ukur (sudah dijalankan, 2026-12-04).** Dua model Cohere jauh di atas pencocok kata hari ini (64 kalimat, 57 butuh plugin):

| Cara | Plugin benar ketemu di 6 teratas (recall@6) | Minimal satu benar (hit@6) |
|------|-----|-----|
| `job_match` hari ini | 0,33 | 0,40 |
| `named_by_job` hari ini | 0,52 | 0,54 |
| Cohere v3 + kata, tanpa istilah Indonesia tambahan | 0,98 | 1,00 |
| Cohere v4 + kata, tanpa istilah Indonesia tambahan | 0,99 | 1,00 |
| Cohere v3 + kata, dengan istilah Indonesia tambahan | 1,00 | 1,00 |

Peringatan jujur: kalimat uji dan istilah tambahan ditulis oleh orang yang sama (saya), jadi baris "dengan istilah" terlalu
optimistis (pencocok kata saja sampai 1,00). Baris "tanpa istilah" adalah ukuran yang adil buat membandingkan model. Set uji
perlu kalimat nyata dari pengguna sebelum angka dipakai sebagai gerbang rilis.

**Model yang dikunci: Cohere Embed Multilingual v3, region Singapura.** Titan V2 gak tersedia di Singapura dan akun
graphrt ditolak mengaksesnya di Sydney ("account is being verified"). Cohere v4 hampir sama bagusnya, tapi di Bedrock hanya
bisa dipanggil lewat profil "global" yang bisa memproses di region mana saja, dan itu bertentangan dengan keputusan "Bedrock
Singapura". v3 ada di Singapura, murah, dan sudah cukup. Biaya per bulan: sekitar **US$0,01** (Rp 100-an) di 1.000
permintaan dan sekitar **US$0,75** (sekitar Rp 12.000) di 100.000, termasuk API Gateway (rincian di Lampiran C).
**Biaya uji ukur sebenarnya: US$0,0147** dari batas US$0,05 (hanya Cohere v3 dan v4 yang berjalan).

**Kalau service mati atau lambat.** Builder menunggu paling lama 3 detik, lalu memakai katalog tersimpan di Desktop dan
pencocok kata lama. Gak ada error buat pengguna. Setelah dua kegagalan berturut-turut, service dilewati 5 menit.

**Privasi.** Yang dikirim hanya kalimat yang sudah dipadatkan di Desktop (maks 300 karakter; email, URL, nomor, path dibuang),
lewat POST supaya gak masuk URL atau log. Tanpa isi file, data pengguna, atau daftar plugin terpasang. Service gak menyimpan
kalimat dan gak menulisnya ke log. Kalimat diproses Bedrock di akun graphrt Singapura (keputusan owner 2026-12-04). Log akses
CloudFront milik AWS tetap mencatat IP 7 hari seperti buat semua permintaan lain (diterima owner); docs privasi harus
menyatakannya.

## 2. Urutan kerja (PR kecil)

| # | Repo | PR | Paralel? |
|---|------|----|----------|
| 1 | graphrt-plugins | Rencana, 64 kalimat uji, skrip ukur, fixture vektor, istilah Indonesia (data saja) | Ini PR-nya |
| 2 | graphrt-landing-page | `bedrock:InvokeModel` hanya buat `cohere.embed-multilingual-v3` di role Lambda dan role CI publish | Paralel |
| 3 | graphrt-plugins | CI membangun indeks vektor dan manifest bertanda tangan, upload ke S3 (variabel repo) | Setelah 1 dan 2 |
| 4 | graphrt-marketplace | `POST /v1/search`, mode semantik dan mode kata, throttle, tes kontrak | Paralel dengan 3 (fixture) |
| 5 | graphrt-builder-desktop | Klien pencarian: pemadatan, verifikasi, cache, breaker, cadangan. Belum dipakai prompt | Paralel dengan 3 dan 4 |
| 6 | graphrt-builder-desktop | Prompt dan catatan memakai hasil service | Setelah 4 dan 5 live |
| 7 | graphrt-builder-desktop | Hapus tabel alias dan matcher lama dari jalur utama | Terakhir |

Gerbang sebelum PR 6: recall@6 minimal 0,85 dan hit@6 minimal 0,90 di set uji yang sudah ditambah kalimat nyata, dan kalimat
yang gak butuh plugin tidak mengembalikan plugin.

## 3. Ukuran prompt

Perkiraan 65 token per langkah (dari komentar kode builder). Bagian plugin di prompt hari ini rata-rata sekitar 2.000 token
tapi sering gak berguna (banyak permintaan gak dapat plugin satu pun); sesudah usulan sekitar 3.400 token tetap (6 plugin
kali 8 langkah); seluruh katalog 124.000. Prompt agak naik dari rata-rata hari ini, tapi isinya tepat dan gak tumbuh bersama
katalog. Ukuran asli diukur di PR 6.

## 4. Keputusan yang masih terbuka buat owner

1. **Cohere v3 dikunci, v4 ditinggalkan?** Saran saya ya, karena v4 hanya lewat profil global. Kalau owner lebih suka v4 dan
   menerima pemrosesan lintas region, gantinya satu baris di manifest.
2. **Titan V2** tidak bisa diuji (akses Sydney ditolak sampai akun diverifikasi AWS). Saran: dilewati, karena Singapura gak
   menyediakannya.

Yang saya putuskan sendiri: POST bukan GET, pencocok kata lama tetap sebagai cadangan offline, batas waktu 3 detik, throttle
5 permintaan per detik, dan istilah Indonesia per plugin saya tulis awalnya (ditinjau lewat PR ini).

---

# Lampiran

## A. Bentuk endpoint (soal a)

`POST /v1/search`, JSON, tanpa autentikasi, `Cache-Control: no-store`.

```json
{"q": "tiap pagi cari 10 bisnis di Lampung dan kirim sapaan lewat WhatsApp",
 "k": 8, "kind": "plugin", "channel": "stable",
 "platform": "linux-x64", "app_version": "0.4.0"}
```

`q` wajib, 1 sampai 512 byte. `k` 1 sampai 20, default 8. Sisanya opsional dan memakai filter yang sudah dipahami
`GET /v1/plugins`.

```json
{"seq": 1042, "mode": "semantic", "model": "cohere.embed-multilingual-v3", "took_ms": 41,
 "items": [{"kind": "plugin", "name": "google-maps-scraper", "version": "0.2.2", "channel": "stable",
            "yanked": null, "deprecated": null,
            "score": 0.81, "reason": {"field": "steps", "text": "Google Maps search"},
            "statement": "<graphrt.release/1 text>", "signature": "<minisign>"}]}
```

- Item sama dengan item `GET /v1/plugins` ditambah `score` dan `reason`. Klien memakai jalur verifikasi yang sama
  (`verify_statement` terhadap head, sha256 harus cocok dengan pin head). Item yang gagal verifikasi dibuang.
- `score` 0 sampai 1 dan `reason` **tidak ditandatangani**, sama seperti `total` dan jumlah unduhan sekarang: dipakai
  buat urutan dan tampilan, tidak pernah buat memutuskan apa yang dipasang. `reason.text` adalah potongan (maks 80
  karakter) dari bagian entri bertanda tangan yang paling cocok (nama, deskripsi, judul langkah, atau istilah pencarian),
  jadi klien bisa mengecek potongannya ada di statement yang sudah diverifikasi.
- `mode` `semantic` kalau embedding kueri berhasil, `lexical` kalau Bedrock gagal (service tetap menjawab, pakai BM25 atas
  nama, deskripsi, langkah, dan istilah). Klien boleh memakai keduanya.
- Lantai skor: item di bawah lantai (awal 0,25, disetel dari set uji) dibuang, jadi kalimat tanpa kebutuhan plugin
  mengembalikan `items: []`.
- Kenapa POST: kalimat di query string masuk ke log akses CloudFront. Body POST tidak. Konsekuensinya CloudFront tidak
  menyimpan jawaban di cache; cache dipasang di klien (soal d). Route baru `/v1/search` di CloudFront memakai pola yang
  sama dengan `/v1/publish/*` (cache dimatikan, metode POST diizinkan, tanpa Authorization).
- `GET /v1/plugins?q=` yang ada tetap, dipakai halaman katalog. Pencarian teks sederhana di sana tidak diubah.

Batas penyalahgunaan: tiap permintaan yang masuk ke Bedrock berbiaya sekitar US$ 0,000006. Throttle route 5 per detik
(burst 20) membatasi biaya terburuk sekitar US$ 80 sebulan kalau ada yang menembak terus, ditambah alarm AWS Budgets di
US$ 10. Lambda menyimpan 1.000 kueri terakhir (kunci sha256 kalimat yang dinormalkan, hanya di memori) supaya kalimat
yang sama gak memanggil Bedrock dua kali. AWS WAF (sekitar US$ 6 sampai 10 tetap) hanya kalau throttle terbukti kurang.

## B. Embedding: dibuat dan disimpan (soal b)

Bahan di CI (`graphrt-plugins`, langkah baru setelah statement dan sebelum head diunggah):

1. Tiap statement stable bisa membentuk 3 bidang teks (soal c). Setiap bidang di-hash (sha256 teks + id model).
2. Hash yang sudah ada di indeks sebelumnya dipakai ulang. Hanya teks yang berubah yang dikirim ke Bedrock
   (`input_type: search_document`, `embedding_types: ["int8"]`). Publish rutin hampir tidak memanggil Bedrock.
3. Hasil ditulis ke S3, di luar statement (statement tidak berubah, tidak perlu tanda tangan ulang):

```text
v1/search/<model-id>/<head-seq>.bin     vektor int8, 1024 byte per bidang, urut sesuai manifest
v1/search/current.json                  {"search": "<teks manifest>", "signature": "<minisign>"}
```

Manifest (bertanda tangan dengan kunci rilis, trusted comment `graphrt search model=<id> head_seq=<n> sha256=<sha256 teks>`
sebagai pemisah domain): `model`, `dim`, `head_seq`, `bin_sha256`, dan per plugin
`{"name", "version", "statement_sha256", "fields": [{"field", "text_sha256", "offset"}]}`.

Lambda membaca `current.json` saat cold start dan saat head berubah, mencocokkan tiap entri ke pin head lewat
`statement_sha256` (entri tanpa pin dibuang, entri tanpa vektor dicari lewat BM25 saja), dan memegang matriks di memori.
Ini sanity check seperti pengecekan statement sekarang, bukan batas keamanan: klien memverifikasi statement. Indeks yang
curang atau basi hanya bisa mengacak urutan, persis seperti urutan pencarian sekarang ("Can: hide entries, reorder
search"). Manifest bertanda tangan menambah satu hal murah: Lambda tahu indeks itu memang dari CI, bukan file yang
tertimpa.

Pencarian: kueri dinormalkan (soal c), di-embed (`input_type: search_query`), cosine terhadap semua bidang, skor plugin
adalah bidang terbaik (bobot per bidang: nama+deskripsi 1,0, langkah 0,9, istilah/contoh 1,0), digabung dengan skor kata
(BM25 kecil, bobot 0,2, terutama supaya nama merek seperti "xendit" atau "slack" selalu menang). Bobot disetel di set uji,
bukan ditebak.

**Skala.** 159 plugin kali 3 bidang kali 1 KB = sekitar 0,5 MB. 30.000 plugin = 90 MB int8 (Lambda 1 GB, hitungan cosine
sekitar 50 sampai 100 ms tanpa SIMD, tetap di bawah 1 detik). Di atas itu: vektor biner 128 byte buat saringan awal lalu
hitung ulang int8 buat 200 teratas, atau pindahkan ke DynamoDB/OpenSearch. Rencana induk sudah menyebut titik pindah ini.
Tanpa vector database terpisah sampai jauh melewati puluhan ribu.

**Perbandingan model** (harga publik; saya tidak memanggil Bedrock):

| | Titan Text Embeddings V2 | Cohere Embed Multilingual v3 | Model lokal kecil (multilingual-e5-small, ONNX int8) |
|---|---|---|---|
| Ada di ap-southeast-1 (dicek `list-foundation-models`, akun graphrt, 2026-12-04) | **Tidak**. Ada di Sydney dan Virginia | **Ya** (juga Cohere Embed v4) | Tidak butuh Bedrock |
| Bahasa Indonesia | Terdaftar, tapi AWS menyebut dioptimalkan buat Inggris dan kueri lintas bahasa "sub-optimal" | Multibahasa (100+ bahasa), kueri dan dokumen punya mode terpisah | 94 bahasa menurut kartu model; Indonesia belum saya konfirmasi dari sumbernya |
| Harga | US$ 0,02 per juta token (sumber: blog peluncuran AWS) | US$ 0,10 per juta token (sumber: listing AWS Marketplace; belum saya temukan di halaman harga Bedrock, **dicek ulang di PR 3**) | Gratis, tapi ongkos teknik besar |
| Dimensi | 256, 512, 1024 | 1024 (int8 tersedia) | 384 |
| Latensi tambahan | Lintas region dari Singapura: sekitar 150 sampai 250 ms (perkiraan) | Satu region: sekitar 40 sampai 100 ms (perkiraan) | 50 sampai 150 ms di Lambda arm64, ditambah cold start 1 sampai 2 detik buat memuat model |
| Ongkos teknik | Kecil | Kecil | Besar: runtime ONNX di Rust, model sekitar 120 MB di zip Lambda, versi model harus dikunci di dua tempat |
| Data keluar dari Lambda | Ya (Bedrock, region lain) | Ya (Bedrock, region sama) | Tidak |

**Hasil uji ukur 2026-12-04** (`results-2026-12-04.txt`, 64 kalimat, 159 plugin, tiga bidang per plugin, vektor int8):

- Cohere v3 dan v4 di bawah menghasilkan hasil hampir sama. Dense saja tanpa istilah: v3 recall@6 0,90, v4 0,92. Dengan
  pencocok kata (bobot 0,2): v3 0,98, v4 0,99. Pencocok kata saja tanpa istilah: 0,78.
- Cohere v4 di Bedrock menolak panggilan on-demand langsung dan hanya jalan lewat profil `global.cohere.embed-v4:0`.
  Profil global boleh memproses di region mana pun, jadi v4 gak cocok dengan keputusan "Bedrock Singapura".
- Titan V2 di Sydney: `AccessDeniedException`, "your account is currently being verified" (AWS). Tidak ada vektor, tidak ada
  biaya. Tidak diulang. Titan juga gak ada di Singapura, jadi gak bisa dipakai dengan keputusan yang sama.
- Model lokal belum diuji (tidak ada pustaka embedding terpasang; tidak mengunduh model besar di tugas ini).
- Biaya nyata (hitungan token dari Bedrock): v3 73.184 token = US$ 0,0073, v4 61.853 token = US$ 0,0074, total **US$ 0,0147**.
  Perkiraan sebelum jalan US$ 0,0214 per tiga model. Belum ada tagihan Cost Explorer (tertunda sampai 24 jam); hitungan
  ini dari jumlah token dikali harga publik.

Pilihan: Cohere v3 pada alasan di atas. Model lokal menang di privasi dan biaya nol, tapi ongkos teknik dan cold start
menambah risiko, dan tidak ada alasan kualitas buat mengganti. Titan hanya dipertimbangkan kalau AWS memverifikasi akun dan
owner rela region Sydney.

Model dan bidang tersimpan di manifest, dan Lambda meng-embed kueri dengan model yang tertulis di manifest. Mengganti
model berarti membangun indeks baru di CI (sekitar US$ 0,001 buat 159 plugin, sekitar US$ 0,60 buat 30.000), tanpa
mengubah statement dan tanpa kemungkinan kueri dan dokumen memakai model berbeda.

**Seperti dibangun (PR 3).** `scripts/lib/marketplace-search.mjs` dan `scripts/marketplace-search-index.mjs`. Bedanya dengan
sketsa di atas, dan ini yang dibaca service (`src/search/vectors.rs` di graphrt-marketplace):

- Manifest memuat `model`, `dim` (1024), `head_seq`, `bin_sha256`, dan per versi plugin `name`, `version`,
  `statement_sha256`, `fields[]` dengan `field`, `text_sha256`, `offset` (byte di dalam .bin) dan `text` (teks yang di-embed,
  dipakai BM25 dan `reason`; penyimpangan tambahan dari lampiran ini). `text_sha256` adalah sha256 dari model + teks, jadi
  ganti model berarti embed ulang semuanya.
- Yang diindeks: pointer `stable` dan `beta` tiap plugin, tanpa versi yang di-yank. Bidang `overview`, `steps` (judul dan
  deskripsi langkah dari file detail bertanda hash, plus deskripsi tool) dan `terms` (dari `marketplace-search-terms.json`).
- Berkas: `v1/search/<model-id>/<head-seq>.bin` (int8, 1024 byte per vektor, tanpa header), lalu `v1/search/current.json`
  (`{"search": "<teks manifest>", "signature": "<minisign>"}`). Urutan unggah: .bin dulu, lalu current.json (dengan
  `If-Match` pada etag sebelumnya). Trusted comment: `graphrt search model=<id> head_seq=<n> sha256=<sha256 teks manifest>`.
  Kunci tanda tangan sama dengan kunci rilis; service hanya mencocokkan komentar, hash, dan pin head.
- Embedding hanya untuk teks yang hash-nya belum ada di indeks sebelumnya (vektor lama disalin dari .bin lama). Tanpa
  perubahan, tidak ada panggilan Bedrock dan tidak ada unggahan. Satu run dibatasi 1.500 teks. Model terkunci
  `cohere.embed-multilingual-v3` di ap-southeast-1, `input_type: search_document`, dipanggil lewat AWS CLI dengan role OIDC
  `gha-publish-graphrt-plugins`.
- Dinyalakan dengan variabel repo `MARKETPLACE_SEARCH_INDEX=1` (selain `MARKETPLACE_PUBLISH=1`). Default mati. Langkahnya
  `continue-on-error`: rilis yang sudah terbit tidak gagal karena indeks.

## C. Perkiraan biaya per bulan (soal b)

Asumsi: kalimat dipadatkan rata-rata 60 token; tiap permintaan lolos ke Bedrock (tanpa cache Lambda, jadi batas atas);
Lambda arm64 1 GB, 250 ms; API Gateway HTTP API US$ 1 per juta permintaan (rencana induk); free tier Lambda 1 juta
permintaan dan 400.000 GB-detik.

| | 1.000 permintaan | 100.000 permintaan |
|---|---|---|
| Cohere v3, embedding kueri (60 token x permintaan x US$ 0,10 per juta) | US$ 0,006 | US$ 0,60 |
| Titan V2 (pembanding, US$ 0,02 per juta) | US$ 0,001 | US$ 0,12 |
| API Gateway | US$ 0,001 | US$ 0,10 |
| Lambda (25.000 GB-detik di 100.000) | US$ 0 (free tier) | US$ 0 (free tier) |
| CloudFront (POST, tanpa cache) | US$ 0 (free tier) | US$ 0 (free tier) |
| Embedding dokumen di CI (159 plugin, hanya yang berubah) | kurang dari US$ 0,001 | kurang dari US$ 0,001 |
| **Total (Cohere v3)** | **sekitar US$ 0,01 (Rp 100-an)** | **sekitar US$ 0,7 sampai 0,8 (sekitar Rp 13.000)** |

Angka Lambda dan CloudFront memakai free tier yang sama dengan rencana induk. Di atas free tier Lambda menambah
sekitar US$ 0,0000133 per GB-detik. Semua angka perkiraan dari harga publik dan belum diukur.

## D. Teks yang diindeks, dan bahasa Indonesia sehari-hari (soal c)

Tiga bidang per plugin, semua dibuat otomatis di CI dari data yang sudah ada kecuali bidang 3:

1. **overview**: `display_name`, `name`, `description` (dari statement) dan, kalau ada, kategori (`source`, `publisher`).
2. **steps**: judul dan deskripsi langkah dari file detail (`nodes[].title` dan `nodes[].description`), plus nama tool
   (`tools[].description`). Maksimal sekitar 400 token per plugin; plugin dengan 39 langkah dipotong, langkah dengan kata
   unik didahulukan. Nama field konfigurasi, skema, dan output tidak diindeks (itu urusan prompt, bukan pencarian).
3. **terms**: istilah pencarian Indonesia dan Inggris plus 2 sampai 4 kalimat contoh permintaan. Disimpan di berkas
   baru `marketplace-search-terms.json` di graphrt-plugins (polanya sama seperti `marketplace-state.json`: ditinjau lewat
   PR, divalidasi oleh skrip `check-*`). Contoh: `bmkg` -> `gempa, gempa bumi, cuaca desa, prakiraan, peringatan dini,
   earthquake, "kabari saya kalau ada gempa"`. Nanti plugin pihak ketiga boleh menyertakan blok `search` opsional di
   manifest-nya; sampai itu ada, entri tanpa istilah tetap ketemu lewat bidang 1 dan 2.

Catatan: mengubah berkas istilah tidak mengubah statement (statement bertanda tangan menunjuk file detail yang di-hash;
istilah ada di luar itu). Ini sengaja, supaya memperbaiki pencarian tidak memaksa rilis ulang plugin.

**Bahasa Indonesia sehari-hari.** Tiga lapis, urut dari paling murah:

- **Normalisasi kueri** (di klien dan di Lambda, fungsi yang sama): huruf kecil, buang tanda baca, ganti bentuk santai
  ("gak", "nggak", "bikin", "kasih", "tiap", "dong", "nih") ke bentuk baku lewat tabel kecil ~60 entri. Tabel ini hanya
  memperbaiki kueri, bukan menerjemahkan.
- **Model multibahasa** (Cohere v3) menangani pemetaan makna Indonesia ke teks plugin Inggris.
- **Bidang `terms`** menutup celah yang gak bisa ditutup model: istilah lokal yang gak ada padanan jelas ("libur
  nasional", "ongkir", "resi", "nota", "QRIS", "BPS", "kecamatan"), nama layanan lokal, dan campuran Inggris-Indonesia.
  Risiko yang saya lihat: AWS memperingatkan kueri lintas bahasa lebih lemah di Titan; Cohere belum saya uji. Itu sebabnya
  bidang `terms` memuat kalimat Indonesia nyata, supaya sebagian kueri cocok bahasa-ke-bahasa. Uji ukur yang
  memutuskan, bukan dugaan ini.

Bobot BM25 kecil (0,2) menjaga nama merek: model embedding sering lemah di nama diri seperti "Xendit" atau "Fonnte".

## E. Cadangan dan cache di klien (soal d)

Desktop (`src-tauri/src/plugins`, modul baru `plugin_search`):

- **Batas waktu**: 3 detik total (koneksi 1 detik). Lambda yang dingin butuh sekitar 1 sampai 2 detik buat memuat indeks
  dari S3; layar builder mengirim `GET /v1/healthz` begitu dibuka, sebelum orang selesai mengetik, supaya Lambda sudah
  hangat. (Alternatif lebih mahal, provisioned concurrency, tidak dipakai.)
- **Cache klien**: kunci sha256 kalimat yang dinormalkan + `k` + head `seq`; TTL 24 jam; di memori dan di berkas
  (`plugin-search-cache.json`, maks 200 entri, hanya hash dan hasil, tanpa teks kalimat). Seq head berubah mengosongkan
  cache. Kalimat yang sama (misalnya revisi berulang) tidak memanggil service lagi.
- **Rantai cadangan**, tidak pernah error ke pengguna: (1) cache, (2) service, (3) pencocok lokal atas katalog tersimpan
  (`job_match` dan `named_by_job` yang ada, ditandai `source: local`). Catatan di prompt mengatakan hasil berasal dari
  pencocokan kata, bukan service, supaya model gak terlalu yakin.
- **Breaker**: dua kegagalan (timeout, jaringan, 5xx) dalam 5 menit berarti service dilewati 5 menit. Log level info.
- **Verifikasi gagal** (tanda tangan salah, pin tidak cocok, seq turun): sama dengan aturan rencana induk, tidak ada
  fallback ke data yang tidak terverifikasi. Hasil itu dibuang dan jatuh ke cadangan lokal, dan kesalahannya dicatat.
- Kalau seq di jawaban lebih tinggi dari head tersimpan, klien mengambil `/v1/head` dulu (rollback guard yang sama).

## F. Privasi (soal e)

Dikirim: `q` (dipadatkan), `k`, `kind`, `channel`, `platform`, `app_version`. Tidak dikirim: isi file, nama file, data
masukan, rahasia, daftar plugin terpasang, id pengguna.

Pemadatan di Desktop, fungsi murni dengan tes: buang URL, alamat email, nomor telepon dan angka 6+ digit, path file
(`/home/...`, `C:\...`), teks di dalam tanda kutip lebih dari 40 karakter; ambil kalimat permintaan, bukan lampiran;
potong 300 karakter. Pada revisi: perubahan yang diminta + deskripsi agent, bukan dokumen YAML. Nama plugin yang sudah
dipakai dokumen tidak dikirim; builder menambahkannya sendiri (soal f). Tidak ada panggilan model buat memadatkan.

Di service: Lambda tidak menulis `q` ke log (log hanya `mode`, `took_ms`, jumlah hasil; ada tes yang gagal kalau `q` muncul di
log). Tidak ada tabel kueri, tidak ada penghitung per kalimat. Cache Lambda hanya di memori. Statistik tanpa IP (D11) tidak
berubah: tidak ada data baru yang disimpan.

Dua catatan yang saya mau bukakan: (1) log akses CloudFront yang sudah ada mencatat IP 7 hari; POST membuat isi kalimat
tidak ikut, tapi IP-nya tetap ada seperti buat semua permintaan lain (diterima owner 2026-12-04). (2) Kalimat dikirim ke Bedrock
(diizinkan owner 2026-12-04). Dua-duanya harus tertulis di docs privasi marketplace dan di `docs/privacy.md` Desktop, karena Desktop
sekarang menyatakan "tidak mengirim telemetri"; pencarian plugin adalah panggilan jaringan pertama yang membawa teks
permintaan, jadi perlu satu pengaturan di Desktop buat mematikannya (kalau mati, builder langsung memakai cadangan lokal).

## G. Perubahan di builder (soal f)

Berkas yang disentuh (graphrt-builder-desktop, `src-tauri/src`):

- `plugins/plugin_search.rs` (baru): `search_plugins(query, k) -> SearchOutcome { hits, source }`; memakai
  `graphrt_plugin::marketplace::{verify_head, verify_statement}` seperti `plugins/marketplace.rs`, saluran
  `downloader.fetch` yang sama (aturan jaringan #247), `SEARCH_TIMEOUT` yang ada diganti. Menggantikan
  `search_catalog_names`, yang hanya dipakai buat urutan halaman katalog.
- `agent_builder/mod.rs` (baris sekitar 305 dan 521): hasil dipanggil sekali di awal build atau revisi (async, dengan
  batas waktu), disimpan di `PluginHits`, lalu diteruskan ke `prompt::system_prompt` dan ke catatan permintaan.
  Sekarang `plugin_note_for_job` dan `installed_plugins_guide(job)` memanggil `active::current*()` sendiri dan
  menghitung kecocokan dua kali dengan dua matcher berbeda; keduanya diganti satu sumber.
- `plugins/prompt_guide.rs`: `plugin_guide` menerima hasil. Daftar langkah: plugin dari hasil, terpasang dulu, maksimal 6
  plugin (lantai dari `k`), 8 langkah per plugin (langkah yang berbagi kata dengan permintaan didahulukan, `nodes_for_job`
  tetap dipakai), kolom field tetap dibatasi seperti sekarang. Langkah plugin yang belum terpasang diambil dari file
  detail yang sha256-nya dipin statement (`catalog_plugin_nodes`, sudah ada; hanya 6 file kecil, bukan seluruh katalog).
  Dibuang: `CATALOG_ALIASES`, `CATALOG_ALIAS_PHRASES`, dan daftar "Other plugins in the catalog" (hingga 300 nama).
- `plugins/job_match`: jadi `local_match`, hanya cadangan offline dan penambal buat plugin terpasang (lihat bawah).

**Catatan ke model** (menggantikan "Plugins that fit this job"):

```text
Plugins from the Graphrt marketplace that fit this job, best match first (the first ones usually fit):
- `google-maps-scraper` (Google Maps Scraper), installed: steps `google-maps-scraper.search_places` (Search places), ...
- `whatsapp-web` (WhatsApp Web), not installed yet: steps `whatsapp-web.send_message` (Send message), ...
Use their steps (the kind as the node `type`) in place of an `http-request` ... [aturan yang sama seperti sekarang:
tanpa host/IP/URL karangan, tanya di Questions kalau sumber data bisa lebih dari satu, plugin yang belum terpasang
tetap pilihan benar dan kalimat pembuka menyebutnya]. If none of these fits a part of the job, say so under Questions
instead of guessing an address.
```

Skor angka tidak ditampilkan ke model (skornya tergantung model dan berubah kalau model diganti). Urutan sudah cukup.
Kalau hasil `items: []` atau semuanya di bawah lantai, catatan tidak ditulis (sama seperti `None` sekarang).

**Plugin yang sudah terpasang.** Tidak boleh hilang karena peringkat. Aturannya, sebagai gabungan: (a) terpasang dan
muncul di hasil, (b) terpasang dan dipakai dokumen yang sedang direvisi (`plugin_names_in`), (c) terpasang dan cocok
lewat `local_match` (murah, lokal, hanya atas plugin terpasang). Terpasang di luar ketiganya tidak ditulis; kalau orang
menyebut nama plugin itu, (c) menangkapnya. Plugin terpasang selalu ditulis dulu, lalu yang belum terpasang, seperti
catatan sekarang. Perubahan ini juga mengurangi token buat orang yang memasang banyak plugin (sekarang semua langkah
semua plugin terpasang ditulis).

## H. Cara mengetes akurasi (soal g)

Di repo ini (`docs/plans/marketplace-plugin-search/`, nanti pindah ke `graphrt-plugins/scripts/test` atau marketplace):

- `eval-cases.json`: **64 kalimat** (38 Indonesia, 18 Inggris, 8 campuran atau dari uji 4 Des; 6 dari `live_eval.rs`), 57 butuh
  plugin dan 7 tidak. Tiap kasus punya `expected` (plugin yang harus ada) dan `any_of` kalau salah satu cukup. Termasuk kalimat owner
  ("scrape 10 bisnis di Bandar Lampung ... WhatsApp browser") dan kasus yang gagal di `job_match`: "kabari saya kalau ada
  gempa" (BMKG), "hitung ongkos kirim" (RajaOngkir), "bikin kode QR", "ubah rekaman rapat jadi teks", "hapus latar belakang
  foto". Kalimat ini **ditulis dari katalog**, bukan dari log pengguna; 8 di antaranya berbentuk permintaan dari uji builder 4 Des
  (ditulis ulang tanpa merek atau data klien). Istilah Indonesia di `marketplace-search-terms.json` ditulis oleh penulis yang
  sama, jadi hasil "dengan istilah" terlalu optimistis; pakai hasil "tanpa istilah" buat membandingkan model dan tambah
  kalimat nyata dari pengguna sebelum gerbang mutu.
- `baseline_job_match.py`: port Python tangan dari `job_match` dan `named_by_job`, jalan tanpa model:
  `python3 -I baseline_job_match.py <index-v2.json> 3 6 8`. Angka dasar ada di bagian 3. Port ini **belum dibandingkan
  baris per baris dengan keluaran Rust**; PR 6 menambahkan tes Rust yang memakai `eval-cases.json` untuk memastikan.
- Metrik: recall@k (rata-rata pecahan plugin yang benar di k teratas; `any_of` dihitung 1 kalau salah satu ada), hit@k,
  dan jumlah kalimat tanpa kebutuhan plugin yang tetap mengembalikan plugin. k = 3, 6, 8.
- **Tanpa panggilan berbayar di CI**: vektor 64 kalimat dan 159 plugin dihitung sekali pada 2026-12-04
  (`embed_eval.py embed`, biaya nyata US$ 0,0147 buat dua model) dan disimpan di `fixtures/` (int8, base64). `embed_eval.py score
  fixtures cohere-v3 cohere-v4` mengulang pengukuran offline dan gratis; hasil 2026-12-04 ada di `results-2026-12-04.txt`. Tes Rust di marketplace membangun indeks
  dari fixture dokumen, menghitung ranking dengan vektor kalimat tersimpan, dan gagal kalau recall@6 di bawah 0,85 atau
  hit@6 di bawah 0,90. Bagian BM25 dan normalisasi dites langsung. Model lokal dan perbandingan model berjalan di
  laptop dengan skrip yang sama.
- **Ukuran prompt sebelum dan sesudah**: tes Rust di builder membangun `plugin_guide` buat 64 kalimat dengan katalog
  fixture dan mencetak karakter dibagi 4 (perkiraan token), sebelum (matcher lama) dan sesudah (hasil fixture). Targetnya
  maksimal 3.500 token tetap dan nol tumbuh saat fixture katalog diperbesar 10 kali (tes pertumbuhan yang sudah ada di
  `prompt_guide.rs` menjadi dasar). Perkiraan kasar dari data hari ini ada di bagian 3.

Pemeriksaan di luar akurasi: tes kontrak menolak POST di atas 2 KB, `k` di luar rentang, dan `q` kosong; tes memastikan
`q` tidak muncul di log; tes klien memastikan hasil yang tanda tangannya rusak dibuang dan cadangan lokal dipakai.

## I. Urutan PR lintas repo (soal h), rinci

```text
PR1  graphrt-plugins         eval-cases.json, skrip ukur, fixture vektor, marketplace-search-terms.json (159 plugin)
PR2  graphrt-landing-page    bedrock:InvokeModel hanya buat satu ARN model: role graphrt-marketplace-api dan
                             gha-publish-graphrt-plugins. Diterapkan dengan deploy-roles.sh seperti L1.
PR3  graphrt-plugins         scripts/lib/marketplace-search.mjs: bangun teks, hash, embed yang berubah, tulis bin dan
                             manifest bertanda tangan, upload sebelum head. Di belakang variabel MARKETPLACE_SEARCH=1.
                             Bersama itu: periksa harga Cohere di halaman Bedrock (uji ukur sudah jalan, lihat bagian B).
PR4  graphrt-marketplace     POST /v1/search, pemuat indeks, BM25, throttle, route CloudFront, tes kontrak dengan
                             fixture; naik versi Cargo.toml (deploy otomatis dari CI)
PR5  graphrt-builder-desktop plugins/plugin_search.rs, pemadatan kueri, cache, breaker, setelan matikan; belum dipakai
PR6  graphrt-builder-desktop prompt_guide dan catatan model memakai hasil; tes ukuran prompt dan akurasi
PR7  graphrt-builder-desktop hapus CATALOG_ALIASES dll. dari jalur utama; docs privasi
```

Ketergantungan: PR1 dan PR2 paralel; PR3 butuh PR1 (teks istilah) dan PR2 (izin); PR4 bisa jalan dengan fixture sebelum PR3
live, tapi deploy-nya butuh indeks di S3 (sebelum itu service menjawab `mode: lexical`); PR5 sepenuhnya paralel dengan
PR3 dan PR4 (memakai fixture respons); PR6 butuh PR4 dan PR5 live dan gerbang mutu terpenuhi; PR7 terakhir dan boleh
ditunda sampai satu rilis Desktop berjalan tanpa laporan masalah. Tiap repo maksimal 3 sampai 4 PR terbuka, sesuai aturan
rencana induk. Dokumen `marketplace-service.md` mendapat satu baris di bagian 9 saat PR4 live.

## J. Risiko yang saya lihat

- **Kualitas kueri Indonesia belum terbukti.** Itu sebabnya ada gerbang mutu dan uji ukur sebelum PR6. Kalau Cohere v3
  gagal, urutan cadangannya: Cohere v4 (juga di Singapura), model lokal, lalu hanya BM25 + istilah Indonesia (gratis; pada
  katalog 159 plugin mungkin sudah cukup, dan layak diukur di PR1 sebagai batas bawah).
- **Himpunan uji kecil dan buatan sendiri.** 64 kalimat mudah "dihafal" saat menyetel bobot. Sisihkan 15 kalimat yang tidak
  dipakai buat menyetel.
- **Titik gagal baru di jalur build.** Ditutup oleh batas waktu, breaker, dan cadangan lokal; bukan oleh kepercayaan pada service.
- **Service berubah jadi tempat menyuntik peringkat.** Server yang dibobol bisa mengacak atau menyembunyikan plugin (sudah
  diakui rencana induk); tidak bisa menambah plugin atau mengubah isinya, karena klien memverifikasi statement.
  Prompt hanya memuat langkah dari statement/detail yang terverifikasi.
- **Biaya tertinggi saat diserang**: dibatasi throttle dan alarm (bagian A).
