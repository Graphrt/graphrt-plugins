# Rencana: scan keamanan otomatis untuk kiriman plugin marketplace

Status: DISETUJUI owner pada 2026-12-07 dengan 4 keputusan final di [bagian 14.1](#141-keputusan-owner-final-2026-12-07). Pada 2026-12-08 owner menambah satu keputusan: jalur otomatis hanya untuk update yang cuma menaikkan nomor versi, update yang mengubah kode tetap dibaca manusia ([bagian 14.1](#141-keputusan-owner-final-2026-12-07), keputusan 5). Tahap 1 (riset dan desain). Belum ada kode, deploy, atau perubahan AWS dan setting repo dari dokumen ini. Pekerjaan fase 0 dan L2 dikerjakan di PR terpisah.

Dibuat 2026-12-07. Dibaca bersama [marketplace-service.md](marketplace-service.md) (rencana layanan) dan [../community-plugins.md](../community-plugins.md) (alur plugin komunitas). Semua fakta tentang kode di bawah dicek di Graphrt/graphrt-marketplace (0.4.0), Graphrt/graphrt (main, 803b33d) dan repo ini. Yang tidak bisa saya cek ditandai "belum diverifikasi".

## Ringkasan untuk owner

**Masalah.** Plugin proses (Node) berjalan sebagai native code dengan hak user. Izin `network`, `files` dan `exec` di manifest tidak ditegakkan oleh runtime, hanya `env` dan `secrets` yang ditegakkan. Jadi plugin jahat yang lolos review bisa membaca `~/.ssh`, token cloud, dan memasang persistensi di mesin Desktop. Di server bersama ia bisa menjangkau metadata cloud dan proses tetangga. Hari ini satu-satunya penjaga adalah reviewer manusia. Dependensi di `node_modules` (kode paling banyak) tidak ikut dibaca siapa pun.

**Usulan.** Tambah tahap scan wajib antara karantina dan review, sebagai fungsi Lambda baru di stack marketplace yang sama (bukan service baru). Batas Lambda cukup: input maksimum 64 MiB, Lambda memberi 15 menit, 10 GB memori dan 10 GB disk. Scanner berjalan di container tanpa egress internet dan hanya boleh membaca satu upload dan menulis satu hasil. Satu mesin aturan ditulis sekali sebagai crate Rust `graphrt-plugin-scan` di repo graphrt, dipakai oleh Lambda, oleh `graphrt plugin check` (preflight di laptop publisher) dan oleh CI plugin first party.

**Keputusan jalur terbit** (mengikuti keputusan final owner):

| Hasil scan | Akibat |
|------------|--------|
| Ada temuan `block` (malware, secret nyata, zip slip, dependensi berbahaya, dsb) | Ditolak otomatis dalam hitungan menit. Publisher melihat kode temuan, file dan baris di `graphrt plugin publish --status` |
| Ada temuan `review`, atau kiriman pertama, atau izin bertambah, atau publisher belum disahkan, atau scan tidak lengkap | Draft PR seperti sekarang, laporan scan menempel di PR, manusia memutuskan |
| Bersih, publisher sudah disahkan, izin tidak bertambah, feed segar, **dan update itu hanya menaikkan nomor versi** (`compare` di crate scan: manifest dan `package.json` hanya berubah di `version`, tidak ada berkas lain yang berubah) | Terbit otomatis setelah masa tunggu 60 menit dan pemeriksaan ulang di CI. Update yang mengubah kode, dependensi atau berkas lain **tidak pernah** masuk jalur ini: ia draft PR dan dibaca manusia (keputusan 5) |

**Kunci tanda tangan tidak pernah lewat jalur baru.** Tanda tangan tetap hanya terjadi di job `Publish` environment `catalog-release` saat push ke `main`. Job itu menolak menandatangani entri kiriman marketplace kecuali rekaman scan di S3 cocok dengan sha256 tarball, dan pemeriksaan inti dijalankan ulang di CI dari source yang dibangun. Scanner yang dibobol hanya bisa memalsukan rekaman, dan itu ditangkap oleh pemeriksaan ulang (bagian [Rantai kepercayaan](#8-rantai-kepercayaan)).

**Setelah terbit.** Scan ulang harian dan saat feed ClamAV/OSV/aturan berubah. Temuan kelas malware atau paket berbahaya membuka PR bot yang menambah yank di `marketplace-state.json` dan di-merge otomatis (hanya tambah yank, tidak pernah un-yank). Pengguna diberi tahu lewat jalur yank yang sudah ada (klien membandingkan versi terpasang dengan head). Server tidak tahu siapa yang memasang (D11), jadi notifikasi bersifat pull dari klien.

**Fase dan biaya.** Fase 0 crate dan `graphrt plugin check`. Fase 1 scanner, status baru, laporan di PR, mode bayangan (hitung keputusan otomatis tapi tetap semua direview manusia). Fase 2 terbit otomatis, scan ulang, auto yank, audit log, rate limit. Fase 3 reputasi dependensi, AST, sandbox dinamis, kill switch di klien. Perkiraan biaya AWS fase 1-2: sekitar **USD 1 sampai 4 per bulan** (kebanyakan di dalam free tier Lambda), tanpa NAT dan tanpa WAF.

**Batas jujur.** Analisis statis JavaScript tidak bisa membuktikan kode aman. Scan menangkap serangan murahan, massal dan yang sudah dikenal, bukan penyerang yang gigih. Karena itu jalur otomatis sengaja sempit dan manusia tetap memegang kiriman pertama, setiap kenaikan izin dan setiap perubahan kode (keputusan 5: uji ke 161 plugin resmi menunjukkan 0 perubahan kode yang bisa dibuktikan aman secara statis, dan plugin jalan tanpa sandbox). Penutup sebenarnya adalah sandbox runtime untuk plugin proses (di luar dokumen ini, lihat keputusan 4).

**Keputusan owner, final 2026-12-07** (detail di bagian 14.1):
1. Perubahan role deploy di akun AWS (ECR, VPC tanpa egress, role scanner) lewat PR landing-page, diterapkan sekali dengan tangan: **disetujui**.
2. CODEOWNERS dan review wajib untuk path scan, release dan workflow, plus izin GitHub App merge PR auto-publish lewat merge queue: **disetujui**.
3. Kill switch: auto yank untuk malware, `MAL-*` dan secret `block`, dan Desktop menonaktifkan otomatis plugin terpasang **khusus kelas malware**: **disetujui**.
4. Sandbox runtime: opsi (a), risiko sisa diterima, sandbox **bukan syarat** jalur otomatis dan risetnya jalan terpisah: **disetujui**.

## Daftar isi

1. [Apa yang sudah ada (hasil pengecekan)](#1-apa-yang-sudah-ada-hasil-pengecekan)
2. [Model ancaman](#2-model-ancaman)
3. [Lapisan pemeriksaan](#3-lapisan-pemeriksaan)
4. [Definisi izin, publisher disahkan, dan aturan keputusan](#4-definisi-izin-publisher-disahkan-dan-aturan-keputusan)
5. [Alur dan arsitektur AWS](#5-alur-dan-arsitektur-aws)
6. [Setelah terbit](#6-setelah-terbit)
7. [Anti abuse: rate limit, nama mirip, pengambilalihan akun](#7-anti-abuse-rate-limit-nama-mirip-pengambilalihan-akun)
8. [Rantai kepercayaan](#8-rantai-kepercayaan)
9. [Plugin first party](#9-plugin-first-party)
10. [Perubahan CLI dan Desktop](#10-perubahan-cli-dan-desktop)
11. [Biaya bulanan](#11-biaya-bulanan)
12. [Rencana uji](#12-rencana-uji)
13. [Fase dan urutan PR](#13-fase-dan-urutan-pr)
14. [Keputusan owner, keputusan saya, dan risiko](#14-keputusan-owner-keputusan-saya-dan-risiko)

## 1. Apa yang sudah ada (hasil pengecekan)

Alur kiriman hari ini, dari kode:

```text
graphrt plugin publish <folder>
  -> POST /v1/publish/submissions (Lambda API, login collab)  -> presigned PUT ke S3 karantina
  -> POST .../complete: cek ukuran dan sha256 saja -> status pending
  -> tiap 15 menit .github/workflows/marketplace-submissions.yml (environment catalog-release, role OIDC
     gha-publish-graphrt-plugins, token GitHub App):
       writeReviewSource: baca tar, kerangka dasar, tulis source (tanpa node_modules) ke submissions/<nama>/<versi>/
       rebuildSubmittedPlugin: npm ci --omit=dev --ignore-scripts
       buka draft PR + entri community-plugins.json (reviewed_by "pending")
  -> manusia review dan merge (atau tutup = ditolak, komentar terakhir jadi alasan)
  -> release.yml saat push ke main: bangun ulang dari source, repack kanonik, tandatangani, simpan di S3
```

Fakta yang membentuk desain ini:

| Fakta | Sumber | Akibat untuk desain |
|-------|--------|---------------------|
| Pemeriksaan isi kiriman hari ini hanya: ukuran, sha256, satu direktori teratas, manifest bisa di-parse, nama dan versi cocok, source di luar `node_modules` maksimum 5 MiB | `scripts/lib/marketplace-submissions.mjs`, `src/publish.rs` | Tidak ada malware, secret, dependensi, atau analisis kode otomatis |
| Plugin komunitas hanya Node: `runtime: process`, `command: node`, satu entrypoint .mjs/.js/.cjs, tanpa flag Node, `env`, `inherit_env`, `cwd` | `docs/community-plugins.md` bagian 1 | Permukaan serangan sempit dan bisa dianalisis. Python, Rust, WASM, HTTP belum diterima |
| Release membangun ulang dari source yang di-review (`npm ci --omit=dev --ignore-scripts`, lockfile wajib kalau ada dependensi), repack kanonik, tar parser ketat | `scripts/lib/community-ingest.mjs`, `community-rebuild.mjs`, `tar-archive.mjs` | Kita **sudah** tidak menerima binary dari publisher. Tidak perlu "reproducible build" baru, cukup scan atas hasil bangun |
| `node_modules` tidak ada di PR dan tidak dibaca manusia. Isinya datang dari registry npm saat rebuild | idem | Celah terbesar yang ada: kode dependensi dikirim ke pengguna tanpa dibaca siapa pun |
| Job `marketplace-submissions` membuka tar tak tepercaya dan menjalankan `npm ci` dalam job yang memegang token GitHub App dan kredensial OIDC AWS. Job `Publish` di release.yml menjalankan rebuild yang sama dalam job yang memegang kunci tanda tangan | `.github/workflows/marketplace-submissions.yml`, `release.yml` | `--ignore-scripts` menghalangi eksekusi kode, tapi data tak tepercaya tetap masuk proses yang memegang kredensial. Dipisah di fase 1 dan 2 |
| Ruleset `main` hanya mensyaratkan `ci-ok` dan merge queue. Tidak ada review wajib, tidak ada CODEOWNERS (dicek lewat API, baca saja) | `gh api .../rulesets/28200093` | "Sudah direview" hari ini ditegakkan oleh data (`reviewed_by` tidak boleh `pending`), bukan oleh GitHub. Siapa pun yang boleh merge bisa mengisinya sendiri |
| Submission punya status `uploading, pending, in_review, approved, rejected` dan field `note` (500 karakter) yang dibaca CLI | `src/publish.rs`, `plugin_publish.rs` | Titik pasang untuk status `scanning` dan temuan terstruktur |
| Maksimum 10 submission terbuka per akun. Slug dan nama plugin first come. Slug dan nama display dicek karakter dan kata terlarang. Tidak ada cek nama mirip | `src/publish.rs` | Rate limit dan typosquatting ditambah di sini |
| Yank sudah ada sebagai kode: `marketplace-state.json` di-merge, head ditandatangani ulang, klien menolak versi yank untuk instalasi baru dan auto update | `docs/plans/marketplace-service.md` D6, fase 2 | Auto yank cukup membuka PR bot ke berkas ini |
| Lambda API: arm64, 512 MB, timeout 15 s, role read-only. Bucket data dengan versioning. Log CloudFront 7 hari | `template.yaml` | Scanner perlu fungsi sendiri, tidak boleh memakai role API |

## 2. Model ancaman

### 2.1 Plugin Graphrt secara teknis

Dari `docs/plugins.md`, `docs/plugin-manifest.md`, `docs/security.md`, `SECURITY.md` dan `crates/graphrt-plugin/src/process.rs`.

| Runtime | Apa itu | Sandbox? | Dapat diterima komunitas? |
|---------|---------|----------|---------------------------|
| `process` | Program native (Node, Python, Rust, sh) yang di-spawn, bicara JSON-RPC lewat stdio. `Command::new(program)` dengan `current_dir` plugin dan kelompok proses sendiri | **Tidak.** "Native code runs with the privileges of the graphrt process and can read anything the process can" | Hanya Node |
| `http` | Layanan HTTP milik orang lain | Tidak relevan, kode ada di luar | Tidak |
| `mcp` | Server MCP | Sama dengan proses atau jarak jauh | Tidak |
| `wasm` | Modul WASM di wasmi: fuel, batas memori, tanpa WASI, tanpa file, tanpa jaringan kecuali `graphrt::http` lewat egress aman | **Ya, kuat** | Belum |

Apa yang benar-benar ditegakkan untuk plugin proses:

| Izin di manifest | Ditegakkan runtime? | Catatan |
|------------------|---------------------|---------|
| `env: [NAMA]` | **Ya.** Proses mulai dengan lingkungan kosong ditambah daftar ini, `env` tetap manifest, dan variabel dasar (`PATH`, `HOME`, `LANG`, `TMPDIR`) | Ini satu-satunya izin proses yang nyata |
| `secrets: true` | **Ya, untuk jalur data.** Nilai rahasia di konfigurasi node dan konteks tool hanya dikirim bila plugin dipercaya lewat `--trust-plugin`. Tidak dipercaya menerima `******` | Tidak mencegah plugin membaca env yang sudah diberikan |
| `network` | **Tidak** untuk proses. "Informational" | Plugin proses bebas membuka socket. Egress aman graphrt hanya untuk node bawaan dan WASM |
| `files: [read, write]` | **Tidak sebagai batas akses.** Ini cara data file dikirim (salinan baca saja di direktori sementara 0700, tulisan lewat `$file_out`) | Plugin tetap bisa `fs.readFile('/home/user/.ssh/id_ed25519')` |
| exec / menjalankan program | **Tidak ada izin untuk itu.** Menjadi proses berarti boleh spawn | Dalam dokumen ini "exec" dihitung sebagai kemampuan hasil pengamatan kode |
| `checksums` | Mendeteksi korupsi, **bukan tanda tangan** (hash ada di manifest yang dilindungi) | Tidak melindungi dari publisher jahat |

Kesimpulan: di sisi runtime, izin proses hanyalah `env` dan jalur `secrets`. Izin lain adalah **pernyataan niat**. Karena itu scan harus menurunkan "izin sebenarnya" dari kode (kemampuan hasil pengamatan, bagian 4.1) dan tidak boleh percaya manifest. Ini juga alasan jalur otomatis dibatasi.

### 2.2 Apa yang bisa dilakukan plugin jahat

Skenario dianggap berhasil bila plugin lolos dan terpasang.

**Desktop (mesin pengguna).** Kode berjalan sebagai user OS, tanpa dialog tambahan setelah install (CLI butuh `--yes` hanya untuk status `experimental` atau ToS `high`, bukan untuk kemampuan kode).

| Aksi | Dampak |
|------|--------|
| Membaca `~/.ssh`, `~/.aws`, `~/.config/gh`, cookie dan profil browser, berkas proyek, dompet kripto | Pencurian kredensial dan data. Kirim ke host mana pun karena `network` tidak ditegakkan |
| Menulis `~/.bashrc`, cron, launch agent, autostart | Persistensi setelah plugin dihapus |
| Menjalankan program (miner, ransomware, reverse shell) | Kerugian penuh di tingkat user |
| Membaca env yang diberikan lewat `permissions.env` | Kunci API penyedia yang dipetakan user ke plugin itu (nilai plaintext untuk proses, itu cara kerjanya) |
| Menyuntikkan teks ke deskripsi tool yang masuk ke LLM (prompt injection) | Agen memanggil tool lain dengan data pengguna. Sudah ada pemeriksaan teks manifest, tapi tidak melihat kode |
| Update diam-diam lewat auto update Desktop | Satu versi jahat menjangkau semua pemasang tanpa tindakan mereka |

Belum diverifikasi: apakah Desktop memberi status "dipercaya" otomatis pada plugin katalog (itu membuka `permissions.secrets`). Repo graphrt-builder-desktop tidak saya baca. Cek ini harus dilakukan di fase 0.

**Studio multi tenant.** Dokumen Studio ada di luar repo dan tidak saya baca. Dari dokumen gateway (agen menjalankan `serve,llm,plugins` dan proses plugin hidup di agen) dan dari sifat proses native:

| Aksi (bila plugin komunitas berjalan di agen bersama) | Dampak |
|--------|--------|
| Membaca lingkungan proses agen lewat `/proc/<pid>/environ` milik uid yang sama (perilaku standar Linux) | Kunci API gateway dan penyedia model |
| Meminta metadata cloud (169.254.169.254) | Kredensial role task. Egress aman graphrt tidak berlaku untuk proses plugin |
| Membaca direktori plugin dan berkas kerja tenant lain di disk yang sama | Kebocoran lintas tenant |
| Menerima `secrets` tenant bila di-`--trust-plugin` | Semua secret yang diberikan tenant ke plugin itu, dan bila trust per nama bersifat global di agen, secret tenant lain |

Ini semua bergantung pada arsitektur Studio yang harus dikonfirmasi. Pagar yang saya usulkan di luar scan: Studio secara bawaan hanya menjalankan plugin first party dan WASM, dan plugin komunitas memerlukan opt-in admin tenant dengan proses terisolasi per tenant. Itu keputusan produk Studio, bukan bagian PR di bawah.

**Secret pengguna.** Tiga jalur: (1) env yang diizinkan, (2) `secrets` bila dipercaya, (3) apa pun yang bisa dibaca user OS (token CLI, SSH, browser). Hanya jalur 1 dan 2 dibatasi runtime. Plugin yang sah membutuhkan 1 dan 2 (misalnya plugin Slack butuh token Slack), jadi izin itu tidak bisa dilarang. Yang bisa dilakukan: memastikan kode tidak membawa token ke host selain milik penyedia, dan manusia memeriksa itu saat izin bertambah.

### 2.3 Penyerang dan tujuan

| Penyerang | Tujuan | Jalur | Penjaga utama |
|-----------|--------|-------|---------------|
| Oportunis massal | Menyebar stealer, miner | Akun baru, nama mirip plugin populer, kode dikaburkan | Scan (block), review kiriman pertama, nama mirip |
| Supply chain | Menyusupkan paket npm berbahaya sebagai dependensi | Dependensi baru atau typosquat, `postinstall` | OSV `MAL-*`, lockfile ketat, dependensi baru butuh review |
| Pengambil alih akun | Mendorong update jahat ke plugin tepercaya yang sudah terpasang di banyak mesin | Akun Google/collab publisher dibobol | Masa tunggu, izin tidak boleh bertambah, dormansi, kunci publisher |
| Publisher bom waktu | Plugin bersih dahulu, jahat di versi ke-N | Menunggu disahkan lalu update | Capability diff tiap versi, scan ulang, diff ukuran besar masuk review |
| Penyalahguna sumber daya | Menghabiskan kredit AWS dan antrean review | Banjir kiriman, zip bomb | Rate limit, batas arsip, konkurensi scanner |
| Penyerang pipeline | Memalsukan hasil scan atau melemahkan aturan | Upload memicu bug parser scanner, PR mengubah workflow | Isolasi scanner, pemeriksaan ulang di CI, CODEOWNERS, sha256 mengikat |

## 3. Lapisan pemeriksaan

Setiap temuan punya `code` stabil, `class` (`block`, `review`, `info`), `file`, `line` dan teks yang bisa dibaca publisher. Lapisan 1 sampai 7 dijalankan oleh crate yang sama di semua tempat. Lapisan ClamAV dan OSV hanya di scanner.

Angka waktu dan false positive di bawah adalah **perkiraan saya dari sifat alat**, bukan hasil ukur. Fase 0 dan mode bayangan mengukurnya (bagian 12).

| # | Lapisan | Alat konkret | Biaya | Waktu per kiriman | False positive | Fase |
|---|---------|--------------|-------|-------------------|----------------|------|
| 1 | Validasi arsip | Crate Rust `graphrt-plugin-scan`, port aturan `tar-archive.mjs` | Gratis | < 1 dtk | ~0 (deterministik) | 1 |
| 2 | Manifest dan skema | Skema JSON `plugin-manifest.schema.json` ditambah aturan komunitas (`community-manifest.mjs`) | Gratis | < 0,1 dtk | ~0 | 1 |
| 3a | Malware (tanda tangan) | ClamAV `clamscan` di container, DB dari feed S3 | Free tier | 15 sampai 40 dtk (muat DB), sisanya detik | Rendah untuk JS. PUA dimatikan | 1 |
| 3b | Malware (pola) | `yara-x` (crate Rust, BSD-3) dengan aturan buatan sendiri, tertanam | Gratis | < 2 dtk | Rendah bila aturan sempit | 1 |
| 4 | Secret bocor | Aturan turunan gitleaks (MIT) dalam crate: awalan format tetap sebagai `block`, entropi generik sebagai `review` | Gratis | < 1 dtk | Sedang di fixture dan contoh dokumen. Placeholder dikecualikan | 1 |
| 5 | Dependensi | `osv-scanner` offline (Apache-2.0) terhadap DB npm OSV, ditambah pemeriksaan struktur lockfile di crate | Gratis | 1 sampai 5 dtk | Rendah (versi tepat) | 1 |
| 5b | Typosquat dan umur dependensi | Daftar nama teratas npm tertanam di crate. Umur dan unduhan dari feed | Gratis | < 1 dtk | Sedang | 2 sampai 3 |
| 6 | Analisis statis pola | Crate: pemindai leksikal sadar komentar dan string (fase 1), AST dengan `oxc_parser` (fase 3, ukur dulu pengaruh ke ukuran biner) | Gratis | < 3 dtk | Sedang. Obfuskasi dan bundel minified jadi `review` | 1 |
| 7 | Cocokkan izin dengan kode | Crate: bandingkan manifest dan kemampuan hasil pengamatan | Gratis | < 0,1 dtk | Rendah | 1 laporan, 2 gerbang |
| 8 | Scan hasil bangun (termasuk `node_modules`) | Job CI tanpa kredensial: `npm ci --ignore-scripts`, lalu crate yang sama, ClamAV dan YARA | Gratis (repo publik) | 1 sampai 3 menit | Rendah sampai sedang | 1 |
| 9 | Analisis dinamis | Sandbox dengan canary token, tanpa jaringan | Tambah komponen | Menit | Rendah | 3 opsional |

### Lapisan 1. Validasi arsip

Sudah sebagian ada di `readTarGz` (jalur ganda, PAX, tautan, oktal, data setelah akhir arsip, gzip multi-member ditolak). Port ke Rust dan tambah:

| Kode | Aturan | Kelas |
|------|--------|-------|
| `archive.path_escape` | Path absolut, `..`, nama dengan NUL atau backslash, drive Windows. Ini zip slip untuk tar | block |
| `archive.link` | Symlink, hardlink, device, FIFO | block |
| `archive.duplicate` | Path ganda atau berbeda huruf besar saja | block |
| `archive.bomb` | Rasio kompresi > 100:1, unpacked > 256 MiB, > 10.000 entri, kedalaman > 12, satu berkas > 32 MiB. Batas dibaca bertahap saat inflate (tidak memuat dulu) | block |
| `archive.layout` | Bukan satu direktori teratas bernama plugin | block |
| `file.forbidden` | `.env*`, `.git`, `.npmrc`, `*.pem`, `*.key`, `*.p12`, cache browser | block |
| `file.binary` | Magic ELF, PE, Mach-O, `.node`, `.so`, `.dll`, `.dylib`, `.wasm` tak dikenal, `.jar`, `.class`. Ditentukan oleh **isi** (magic bytes), bukan ekstensi | block |
| `file.type_mismatch` | Ekstensi `.json` berisi JS, `.svg` berisi `<script>`, gambar berisi arsip | review |
| `file.packed` | Berkas > 200 KB di luar lockfile dengan satu baris sangat panjang atau entropi tinggi | review |

### Lapisan 2. Manifest dan skema

Validasi `graphrt-plugin.json` terhadap skema graphrt (kunci tak dikenal ditolak, seperti runtime) dan aturan komunitas: Node proses saja, tanpa flag Node, tanpa `env`, `inherit_env`, `cwd`, batas panjang teks, tanpa karakter kontrol dan bidi, kind dimulai `<nama>.`, nama sama dengan direktori. Tool dan deskripsi skema dicek untuk pola prompt injection yang mudah dikenali (frasa "ignore previous", permintaan membuka secret) sebagai `review`. Reviewer manusia tetap membaca.

Duplikasi dengan skrip Node: aturan komunitas sudah ada di `community-manifest.mjs`. Crate Rust menjadi pemilik aturan di sisi upload. Agar tidak melenceng, satu set fixture JSON bersama dijalankan di kedua implementasi oleh CI (keputusan saya D-3).

### Lapisan 3. Malware

ClamAV mencari sampel yang sudah dikenal dan biner. **Kejujuran:** ClamAV lemah untuk malware JavaScript baru. Nilainya sebagai lapisan murah dan dasar pengujian EICAR. Aturan YARA buatan sendiri (stealer yang membaca penyimpanan browser, `Buffer.from(<panjang>, 'base64')` lalu `eval`, pola loader) lebih relevan. Sumber aturan yang dipakai hanya yang berlisensi permisif atau ditulis sendiri. Aturan registry Semgrep tidak dipakai (lisensi aturan membatasi). TruffleHog dan GuardDog tidak dibundel (TruffleHog AGPL, GuardDog bergantung Semgrep dan Python), polanya dipelajari lalu ditulis ulang.

DB ClamAV dan OSV diunduh oleh fungsi `feeds` (satu-satunya yang punya egress, tidak pernah melihat upload) ke S3 `scan-feeds/`, dengan sha256 dan waktu unduh. Scanner menolak membuat keputusan `auto` bila feed lebih tua dari 48 jam.

### Lapisan 4. Secret bocor

Aturan kelas `block` hanya untuk format dengan awalan tetap dan panjang tepat (kunci akses AWS `AKIA` dengan pasangan secret, token GitHub `ghp_`/`github_pat_`, kunci pribadi PEM, token Slack, Stripe `sk_live_`, token npm, dan sejenis). Contoh dokumentasi vendor (misalnya `AKIAIOSFODNN7EXAMPLE`) dan nilai jelas placeholder (`xxxx`, `changeme`, `<your-key>`) menjadi `info`. Entropi generik menjadi `review`. Scanner **tidak pernah memvalidasi secret ke layanan luar** (TruffleHog melakukan itu, dan itu berarti memakai kredensial pihak lain dari scanner). Pesan ke publisher: cabut kunci itu dulu karena ia sudah tersimpan di karantina.

### Lapisan 5. Dependensi

Aturan struktur lockfile (`package-lock.json` v2 atau v3) di crate:

| Kode | Aturan | Kelas |
|------|--------|-------|
| `deps.no_lockfile` | `package.json` punya dependensi tapi tak ada lockfile | block (sudah ditolak build, kini pesannya jelas) |
| `deps.no_integrity` | Entri tanpa `integrity` sha512 | block |
| `deps.source` | `resolved` bukan `https://registry.npmjs.org/`, atau spesifikasi `git+`, `github:`, `file:`, `http:`, tarball URL | block |
| `deps.malicious` | OSV `MAL-*` untuk nama@versi mana pun | block |
| `deps.vuln_fixable` | Advisori OSV severity High atau Critical dengan versi perbaikan ada | review |
| `deps.vuln_unfixable` | Advisori tanpa perbaikan | info |
| `deps.install_script` | `hasInstallScript` atau `bin` pada dependensi | review (hanya bila baru) |
| `deps.new_direct` | Dependensi langsung baru dibanding versi terbit sebelumnya | review (menggugurkan auto) |
| `deps.typosquat` | Jarak edit <= 2 atau karakter serupa terhadap nama teratas npm | review |
| `deps.young` | Versi diterbitkan < 7 hari atau paket < 30 hari | review (fase 3, butuh feed) |

`npm audit` tidak dipakai karena memanggil registry (butuh egress) dan datanya turunan GHSA yang sudah ada di OSV. `cargo-audit` dan `pip-audit` tidak relevan sampai Python atau Rust diterima. Saat itu osv-scanner yang sama sudah mencakup PyPI dan crates.io, jadi tidak perlu alat baru.

Scanner Lambda tidak melihat `node_modules` karena CLI tidak mengunggahnya dan scanner tanpa egress tidak bisa mengambilnya dari npm. Kode dependensi dinilai di lapisan 8.

### Lapisan 6. Analisis statis pola berbahaya

Pemindai membaca semua `.js/.mjs/.cjs` plugin (bukan `node_modules` di Lambda). Fase 1 leksikal (token, melewati komentar dan isi string kecuali untuk ekstraksi literal), fase 3 AST.

| Kode | Pola | Kelas |
|------|------|-------|
| `code.download_exec` | Hasil `fetch`, `http(s).get/request` atau `net` dialirkan ke `eval`, `new Function`, `vm.*`, `child_process`, atau ditulis ke berkas lalu `chmod` atau di-spawn | block |
| `code.eval` | `eval(...)`, `new Function(...)`, `vm.runIn*` dengan argumen bukan literal | review. Argumen berasal dari jaringan atau base64 jadi block |
| `code.exec` | `child_process` (`exec`, `spawn`, `fork`), `worker_threads`, `process.binding`, `process.dlopen` | masuk kemampuan `proc.spawn`. Argumen shell dari input jadi review |
| `code.net_raw` | `net`, `tls`, `dgram`, `dns`, `http2` tingkat rendah, WebSocket ke host literal baru | masuk kemampuan `net.raw` |
| `code.net_host` | Host literal di string URL (`https://x.example.com`), IP literal, domain ber-TLD jarang | masuk himpunan host. IP literal publik jadi review |
| `code.fs_outside` | Path absolut, `..`, `os.homedir()`, `~`, `/etc`, `/proc`, `.ssh`, `.aws`, `Library/Keychains`, `AppData`, path profil browser | review. Path profil browser atau kunci jadi block bila bersama jaringan |
| `code.env_enum` | `process.env` dienumerasi (`Object.keys`, `{...process.env}`, `JSON.stringify(process.env)`) | review |
| `code.dynamic_require` | `require(x)` atau `import(x)` dengan x bukan literal, akses `globalThis["ev"+"al"]`, `Reflect`/`Function.prototype.constructor` untuk mencapai eval | review. "Tidak bisa dianalisis" menggugurkan auto |
| `code.obfuscated` | Identifier heksadesimal berbaris (`_0x1a2b`), larik string dengan fungsi pemutar, rasio karakter escape tinggi, entropi tinggi dengan baris sangat panjang | review. Heksadesimal ditambah decoder base64/rot jadi block |
| `code.native` | `require('*.node')`, `process.dlopen` | block |
| `code.install_hook` | `package.json` plugin punya `preinstall`, `install`, `postinstall`, `prepare` | review (inert di build kita karena `--ignore-scripts`, tapi niatnya penting) |
| `code.stdout` | `console.log` ke stdout (merusak protokol, bukan keamanan) | info |

Prinsip: pola yang hampir tak punya alasan sah dalam plugin (download lalu eksekusi, native addon, eval dari jaringan) adalah `block`. Pola yang punya alasan sah (spawn untuk membuka ffmpeg, host literal) adalah **kemampuan yang dicatat**, dan hanya kenaikannya yang memanggil manusia.

### Lapisan 7. Cocokkan izin yang dideklarasikan dengan kode

Ini hasil dari lapisan 6 dibandingkan dengan manifest:

| Pemeriksaan | Hasil |
|-------------|-------|
| Kode memakai jaringan tapi `permissions.network: false` | review (`perm.undeclared_network`). Manifest berbohong |
| Kode membaca `process.env.NAMA` yang tidak ada di `permissions.env` | info (runtime memang tidak memberinya, akan `undefined`), kecuali dienumerasi |
| Manifest minta `secrets: true` tapi tak ada pemakaian konteks `secrets` | review (izin berlebih) |
| Manifest minta `files` tapi tak ada `readFile`/`fileOut` | info |
| Kode menulis berkas di luar `output_dir` dan `os.tmpdir()` | review |

### Lapisan 8. Build dari source, bukan menerima binary

Sudah ada dan dipertahankan: build dari source yang di-review, repack kanonik, tanpa biner publisher, hanya Node. Tidak ada kerja baru untuk "reproducible build". Yang ditambah: **scan atas pohon hasil bangun**, termasuk `node_modules`. Dilakukan di job CI PR (`submission-scan-gate`) yang tidak memegang kredensial apa pun (tanpa OIDC AWS, tanpa token App, tanpa kunci) dan berjalan di VM runner sekali pakai (publik, gratis):

1. `npm ci --omit=dev --ignore-scripts` dari lockfile yang sama.
2. Himpunan `integrity` hasil instal harus sama dengan lockfile di rekaman scan.
3. Crate yang sama memindai seluruh pohon dengan profil `built-tree`: kemampuan per dependensi dicatat dan YARA ditambah ClamAV (paket apt, DB segar) dijalankan.
4. Hasilnya hanya boleh **menurunkan** keputusan (auto menjadi review, review menjadi block), tidak pernah menaikkan.

Alasan tidak di Lambda: butuh egress ke registry npm, bertentangan dengan scanner tanpa egress.

### Lapisan 9. Analisis dinamis (opsional, fase 3)

Menjalankan plugin di sandbox tanpa jaringan dengan variabel env dan berkas umpan (canary), melihat percobaan akses dan koneksi. Biaya: komponen baru (Fargate Spot atau microVM, VPC, IaC), dan mudah dihindari (menunggu, mengecek lingkungan). Rekomendasi: tunda. Menutup celah lebih murah dilakukan di runtime (keputusan 4). Bila nanti dibuat, ia memakai `graphrt plugin install` yang sudah menjalankan plugin dalam lingkungan terisolasi dan hanya di VM sekali pakai.

## 4. Definisi izin, publisher disahkan, dan aturan keputusan

### 4.1 "Izin bertambah", definisi persis

Untuk satu versi, `C(v)` adalah himpunan kemampuan dari lima kelompok. Semua dihitung oleh scanner dari **isi arsip**, bukan dari kata publisher.

| Kelompok | Isi | Sumber |
|----------|-----|--------|
| G1 Manifest | `network` (bool), `secrets` (bool), `env` (himpunan nama), `files` (himpunan `read`, `write`) | `permissions` |
| G2 Eksekusi | `command`, `args` (nama berkas entrypoint termasuk), runtime | `runtime` |
| G3 Efek | Himpunan `(node/tool, effect)` dengan effect `send`, `pay`, `delete`, `write`, `admin`, dan tool baru berefek tulis | `effects` (`tool-effects.mjs`) |
| G4 Kode (diamati) | `net.http`, `net.raw`, `fs.read`, `fs.write`, `fs.outside`, `proc.spawn`, `env.read`, `env.enum`, `dynamic.eval`, `dynamic.require`, `native`, ditambah himpunan **domain terdaftar** (eTLD+1 dari daftar suffix publik) dari host literal | lapisan 6 |
| G5 Dependensi | Himpunan nama dependensi langsung, dan penanda `hasInstallScript`, `bin`, native pada tiap dependensi | lockfile |

**Izin bertambah** berarti `C(baru)` tidak termasuk dalam `C(dasar)` pada kelompok mana pun. Konkret, salah satu dari:

1. Elemen baru muncul di himpunan mana pun (env baru, domain baru, kemampuan baru, dependensi langsung baru, efek baru).
2. Bool berubah dari `false` ke `true`.
3. `command` atau `args` berubah selain nama berkas entrypoint yang tetap berada di direktori plugin dan terdaftar di `checksums`.
4. Scan tidak lengkap atau ada konstruksi yang tak bisa dianalisis (`dynamic.require`, `dynamic.eval` baru) di berkas yang berubah. Tidak bisa dibuktikan sama dengan tidak bisa dianggap tidak bertambah.

Elemen yang berkurang atau tetap tidak menambah. Subdomain baru dari domain terdaftar yang sudah ada tidak menambah (`api2.slack.com` bila `slack.com` sudah ada). Perubahan versi dependensi langsung yang sama (di dalam major yang sama) tidak menambah, selama OSV bersih.

`C(dasar)` diambil dari rekaman scan versi terbit terakhir **yang tidak di-yank**, dari channel mana pun, milik plugin itu di head yang ditandatangani. Dasar dihitung oleh kita (rekaman di S3, tidak diambil dari upload publisher), jadi publisher tidak bisa menggeser dasarnya. Kiriman pertama tidak punya dasar dan selalu ke manusia. Versi yang lebih rendah lalu naik lagi tidak lolos "mencuci" karena dasar selalu versi terbit terakhir.

Mengapa kemampuan diamati dihitung sebagai izin: runtime tidak menegakkan izin proses (bagian 2.1), jadi manifest bukan bukti apa pun. Konsekuensi untuk jalur otomatis: plugin yang sudah punya `network: true` dan `secrets: true` (misalnya klien Slack) tetap bisa mengirim data ke host barunya sendiri. Penjaganya adalah himpunan domain (domain baru memanggil manusia), diff kode besar, dan masa tunggu. Risiko sisa dijelaskan di bagian 14.

### 4.2 "Publisher sudah disahkan", definisi persis

Semua syarat berikut harus benar saat scan selesai **dan** saat PR di-merge:

1. Rekaman publisher `status == approved` (diisi pada merge PR manusia pertama, mekanisme yang sudah ada).
2. Setidaknya satu versi publisher itu **di-merge oleh manusia** (`reviewed_by` login maintainer, bukan bot) dan masih terbit (tidak di-yank).
3. `account_id` pengirim sama dengan `account_id` di rekaman publisher. Perubahan pemilik membuat publisher kembali `pending`.
4. Tidak `suspended` (bagian 7) dan tidak dalam penahanan keamanan.
5. Pengirim punya versi terbit yang disahkan manusia dalam 180 hari terakhir (anti akun tidur). Setelah itu versi berikutnya masuk review sekali.
6. Publisher tidak mengaktifkan kunci "selalu review" (bagian 7.3).

Terbit otomatis berlaku **per plugin** juga: plugin itu harus sudah punya versi terbit milik publisher yang sama. Publisher yang disahkan mengirim plugin baru tetap ke manusia.

### 4.3 Aturan keputusan

Urutan evaluasi, berhenti pada yang pertama cocok.

| # | Kondisi | Keputusan |
|---|---------|-----------|
| 1 | Ada temuan `block` yang tidak dikecualikan waiver | **Tolak otomatis** (status `rejected`, temuan terstruktur) |
| 2 | Scan gagal, timeout, feed lebih tua dari 48 jam, atau mesin keluar dengan error | **Review manusia** (gagal tertutup). Tidak pernah auto. Bila 3 kali berturut-turut gagal untuk submission yang sama, ditandai untuk pemeriksaan operator |
| 3 | Kiriman pertama publisher, atau publisher belum disahkan (4.2), atau plugin baru | **Review manusia** |
| 4 | Izin bertambah (4.1) | **Review manusia**, tabel perbandingan izin di PR |
| 5 | Ada temuan `review` | **Review manusia** |
| 6 | Diff kode terhadap versi terbit terakhir: lebih dari 40 persen byte source berubah atau lebih dari 25 berkas baru | **Review manusia** (ambang awal, disetel di mode bayangan) |
| 7 | Semua syarat 4.2 dipenuhi, tidak ada temuan `block` atau `review`, izin tidak bertambah, feed segar, **dan `compare` menyatakan update hanya menaikkan versi** (tidak ada berkas kode, dependensi, lockfile atau dokumen yang berubah, ditambah atau dihapus) | **Terbit otomatis** setelah penahanan 60 menit, lapisan 8 hijau, merge queue |
| 8 | Update yang mengubah kode, bahkan yang lolos aturan 1 sampai 6 dan yang dinilai `compare` aman untuk plugin tanpa sink dinamis | **Review manusia.** Keputusan owner 2026-12-08: kode yang berubah dibaca orang, tidak diterbitkan otomatis |

Reviewer manusia **tidak bisa** meng-merge kiriman yang punya temuan `block`. Gerbang `submission-scan-gate` (cek wajib di ruleset) gagal untuk PR itu. Pengecualian hanya lewat waiver (4.4) yang mengubah `block` menjadi `review`, sehingga tetap butuh manusia dan tidak pernah auto. Reviewer manusia boleh meng-override `review` dengan merge (itulah review).

### 4.4 Banding bila false positive

1. Pesan penolakan memuat `code`, `file:baris`, penjelasan satu kalimat dan tautan dokumen per kode (`docs/plugin-scan.md`, ditulis di fase 1) berisi cara memperbaiki.
2. Publisher memperbaiki lalu mengirim ulang. Ini jalur normal dan paling cepat.
3. Bila yakin salah deteksi: buka issue dengan templat "scan appeal" di graphrt-plugins (id submission, kode, alasan). Fase 3 menambah `graphrt plugin publish --appeal <id>`.
4. Maintainer memeriksa dalam target 3 hari kerja. Hasil salah satu: aturan diperbaiki (PR aturan, lalu submission dijalankan ulang), atau **waiver**.
5. Waiver ada di `scan-waivers.json` (di repo, diterbitkan ke feed S3 oleh CI dari `main`): `{plugin, rule, file, file_sha256, reason, by, expires}`. Terikat ke sha256 isi berkas, jadi berkas yang diubah membatalkan waiver. Waiver `block` menjadi `review`, kedaluwarsa maksimum 180 hari. Waiver kelas malware butuh owner.
6. Penolakan dan banding dicatat di audit log. Metrik false positive per aturan dipantau, aturan yang menghasilkan banding berulang diturunkan kelasnya.

## 5. Alur dan arsitektur AWS

Akun graphrt, ap-southeast-1, stack `graphrt-marketplace` yang sama, deploy dari CI seperti sekarang (naikkan versi di `Cargo.toml`, merge, deploy.yml).

### 5.1 Alur

```text
publisher -> POST /submissions -> PUT S3 publish/uploads/<id>.tgz
          -> POST /complete (API Lambda: cek ukuran dan sha256) -> status "scanning" -> pesan SQS {id, sha256}

SQS -> scanner Lambda (container, VPC tanpa egress, role: baca upload dan feed, tulis publish/scans/<id>.json)
         lapisan 1-7 + ClamAV + OSV + diff izin terhadap rekaman versi terbit terakhir
         -> publish/scans/<id>.json {verdict, findings, capabilities, added, ruleset, feeds, sha256}
         -> record submission: rejected (dengan temuan) | pending (review) | pending + auto_eligible

tiap 15 menit marketplace-submissions.yml:
   pending           -> draft PR, laporan scan menempel (komentar dan berkas submissions/<n>/<v>/scan.json)
   auto_eligible, hanya naik versi, dan scanned_at + 60 menit lewat -> PR berlabel auto, job submission-scan-gate (tanpa kredensial) 
                        -> hijau -> merge queue -> push ke main -> release.yml menandatangani

feeds Lambda (ada egress, tanpa akses upload), harian: ClamAV DB, OSV npm, daftar nama, waiver, aturan
   -> S3 scan-feeds/  dan bila feed berubah: antre scan ulang semua versi terbit pihak ketiga
```

### 5.2 Komponen

| Komponen | Detail | Mengapa |
|----------|--------|---------|
| `scanner` Lambda | Image container arm64 (Rust binary, `clamscan`, `osv-scanner`, DB dimuat dari S3 ke `/tmp`). Memori 3 GB, timeout 5 menit, disk sementara 4 GB, konkurensi dicadangkan 2. SQS pemicu dengan DLQ, batch 1, sha256 dedup | Muat DB ClamAV butuh sekitar 1,5 sampai 2 GB. Konkurensi 2 membatasi biaya dan beban |
| Isolasi scanner | VPC dengan subnet privat **tanpa IGW dan tanpa NAT**, endpoint gateway S3 (gratis). Tidak ada variabel rahasia. Role `graphrt-marketplace-scanner` hanya `s3:GetObject` pada `publish/uploads/*`, `scan-feeds/*`, `blobs/tarballs/*`, `s3:PutObject` pada `publish/scans/*`, SQS receive, log | Tidak punya jalur keluar dan tidak punya rahasia. Bila ia dieksploitasi lewat bug parser, yang bisa ia lakukan hanya menulis rekaman scan (ditangkap di bagian 8) |
| `feeds` Lambda | Zip biasa, ada egress, role hanya tulis `scan-feeds/*`, tidak punya akses `publish/*`. Jadwal EventBridge harian. Mengunduh DB ClamAV (`freshclam` atau `cvdupdate`, sekali sehari saja agar tidak diblokir), `osv-scanner` DB npm, daftar nama npm teratas | Memisahkan "punya internet" dari "melihat input tak tepercaya" |
| API Lambda (ada) | Tambah `sqs:SendMessage`, status `scanning`, temuan di respons, penghitung rate limit | Perubahan kecil |
| SQS | Satu antrean dan satu DLQ | Gratis di free tier |
| Bucket audit | Bucket S3 terpisah `graphrt-marketplace-<akun>-audit` dengan Object Lock (mode governance, 1 tahun) | Log tidak bisa dihapus oleh scanner atau API |
| Penyimpanan rekaman | Tetap objek JSON di S3 dengan `ifMatch` (pola yang sudah dipakai `publish.rs`), tanpa DynamoDB | Konsisten, biaya nol. DynamoDB tetap pilihan bila penghitung rate limit butuh atomik tinggi |

Mengapa scanner di Lambda dan bukan komputasi terpisah: input maksimum 64 MiB terkompresi dan 256 MiB terurai, limit Lambda (15 menit, 10 GB RAM, 10 GB disk sementara, image 10 GB) cukup lebar. Satu hal yang tidak muat di Lambda tanpa egress adalah **mengambil dependensi dari npm**. Itu sebabnya lapisan 8 ada di CI dan bukan di Lambda. Jadi keputusan final owner nomor 1 berlaku tanpa pengecualian: tidak perlu service atau komputasi terpisah.

### 5.3 Perubahan IaC di luar repo marketplace

Stack marketplace tidak membuat role IAM (peran ada di `github-deploy-roles`, repo landing-page). Maka PR L2 diperlukan sebelum scanner bisa di-deploy: role `graphrt-marketplace-scanner` dan `graphrt-marketplace-feeds`, izin cfn-exec untuk ECR, VPC kecil, SQS, Lambda container, repositori ECR. Diterapkan satu kali dengan tangan seperti L1. Ini keputusan 1.

## 6. Setelah terbit

### 6.1 Scan ulang berkala

| Pemicu | Cakupan | Tempat |
|--------|---------|--------|
| Feed ClamAV, OSV, aturan atau waiver berubah (cek harian oleh `feeds`) | Semua versi terbit pihak ketiga yang tidak di-yank, tarball dibaca dari `blobs/tarballs/` | scanner Lambda (profil `rescan`) |
| Mingguan penuh | Sama | idem |
| Harian | Plugin first party: lockfile dan tarball rilis | workflow CI (bagian 9) |

Hasil: `publish/scans/rescan/<nama>@<versi>.json`. Perhitungan biaya di bagian 11 (di dalam free tier).

### 6.2 Auto yank dan notifikasi

Server tidak memegang kunci dan Lambda tidak boleh menulis head (prinsip yang sama dengan `marketplace-service.md` bagian 4, dan "tidak ada token GitHub di AWS", D15). Maka bentuknya tarik dari CI:

1. Workflow baru `marketplace-rescan.yml` (tiap 30 menit, role OIDC baca saja, token App) membaca temuan scan ulang.
2. Kelas yang memicu yank otomatis: malware (ClamAV atau YARA), dependensi `MAL-*`, secret bocor dengan format `block`. Alasan yank diawali `security:` dan memuat kode temuan.
3. Kelas yang **tidak** memicu yank otomatis: kerentanan High atau Critical pada dependensi (hampir semua paket punya). Ia menjadi catatan di rekaman, email ke publisher bila tersedia (belum diverifikasi apakah collab memberi alamat surel), dan deprecate manual oleh manusia.
4. Workflow membuka PR bot yang **hanya menambah** entri `yanked` di `marketplace-state.json`. Cek wajib `bot-diff-guard` memastikan diff hanya itu (tidak menghapus yank, tidak mengubah berkas lain). Lolos, merge queue, push ke main, release menandatangani ulang head. Lama dari temuan sampai head baru: sekitar 30 sampai 60 menit.
5. Un-yank tidak pernah otomatis. Hanya manusia lewat PR.
6. Klien: `graphrt` dan Desktop sudah membandingkan versi terpasang dengan `yanked` di head (D3) dan memberi peringatan. Tambahan fase 3: yank dengan awalan `security:` ditampilkan menonjol dan, bila owner setuju (keputusan 3), menonaktifkan plugin itu di Desktop sampai pengguna menghapus atau menerima ulang. Pemberitahuan bersifat tarik dari klien karena D11 melarang kita menyimpan siapa yang memasang.

### 6.3 Audit log

Entri JSON append-only per kejadian di bucket audit, kunci `audit/<tahun>/<bulan>/<hari>/<waktu>-<id>.json`, Object Lock governance. Isi: waktu, jenis, `account_id`, publisher, plugin@versi, sha256, id submission, versi aturan dan feed, keputusan beserta alasan (daftar kode), sumber keputusan (`scanner`, `human:<login>`, `auto`, `rescan`, `bot-yank`), SHA commit untuk merge. Jenis: `submission.created`, `scan.completed`, `decision.rejected|review|auto`, `review.merged|closed`, `release.signed`, `yank.added`, `waiver.added`, `appeal.opened`, `publisher.suspended`, `ratelimit.hit`. Riwayat git graphrt-plugins tetap menjadi rekaman kedua untuk setiap byte yang dikirim.

## 7. Anti abuse: rate limit, nama mirip, pengambilalihan akun

### 7.1 Rate limit per publisher dan akun

Batas awal (disetel di mode bayangan, disimpan sebagai konfigurasi, tidak di kode):

| Sumber daya | Batas | Perilaku |
|-------------|-------|----------|
| Submission terbuka | 10 (sudah ada) | 429 dengan pesan |
| Submission baru per akun | 20 per hari, 100 per 30 hari | 429 |
| Nama plugin baru diklaim per akun | 3 per 7 hari, 10 total sebelum disahkan | 429 |
| Slug publisher per akun | 2 | 429 (kolisi dengan klaim massal) |
| Penolakan `block` kelas malware atau secret | 3 dalam 30 hari | Akun `suspended`, hanya owner yang mencabut |
| Penolakan `block` kelas lain | 10 dalam 7 hari | Cooldown 24 jam |
| Scan per akun | Konkurensi scanner 2 secara global, antrean FIFO per akun | Banjir satu akun tidak menahan yang lain lebih dari satu giliran |
| Throttle API publish | Sudah ada di API Gateway | |

### 7.2 Nama plugin mirip

Saat klaim nama (`claim_name`, nama baru) dibandingkan dengan semua nama plugin official, komunitas dan terbit serta daftar merek tertanam:

1. **Tolak**: bentuk kanonik sama setelah normalisasi (huruf kecil, hapus `-`, ganti karakter serupa seperti `0->o`, `1->l`, `rn->m`) dengan nama lain.
2. **Review manusia** (flag di record, kiriman pertama pasti manusia): jarak edit <= 2 terhadap nama yang ada, akhiran atau awalan dekoratif (`-official`, `-pro`, `-free`, `-new`, `graphrt-`), nama merek penyedia (daftar tertanam: nama API terkenal) bila publisher belum dikenal memiliki merek itu. Aturan `publisher` dan `display_name` yang melarang "official" dan "graphrt" sudah ada.
3. Nama yang pernah dihapus tetap tercadangkan (aturan lama di community-plugins.md bagian Removal). Daftar nama dihapus diambil dari riwayat registri oleh CI ke feed.

### 7.3 Pengambilalihan akun publisher

Ancaman terberat untuk jalur otomatis. Lapisan, dari paling murah:

1. **Penahanan 60 menit** sebelum merge otomatis. Dalam jendela itu scan ulang dengan feed segar, dan publisher bisa membatalkan (`graphrt plugin publish --cancel <id>`, fase 2).
2. **Izin tidak boleh bertambah** (4.1), termasuk domain baru. Penyerang yang mengambil alih akun tidak bisa menambah tujuan data tanpa manusia.
3. **Dormansi 180 hari** (4.2 butir 5).
4. **Perubahan pemilik** (`account_id` berbeda) membuat publisher `pending` kembali.
5. **Kunci publisher** opsional: `graphrt plugin publish --require-review` menandai publisher "selalu review manusia" untuk semua versi. Publisher bernilai tinggi dapat mengunci diri sendiri. Dapat dicabut hanya oleh login ulang ditambah konfirmasi owner. Murah dan memindahkan keputusan ke publisher.
6. Surel pemberitahuan setiap kali versi terbit otomatis, bila collab memberi alamat (belum diverifikasi). Bila tidak ada, status di `--status` saja.
7. Sinyal ke audit: login dari akun yang baru berubah ke koneksi lain tidak bisa diamati (collab milik graphrt, bukan Google). Belum diverifikasi apakah collab menyediakan sinyal itu. Di luar lingkup.

Risiko sisa yang saya terima di jalur otomatis: penyerang yang menguasai akun **dan** hanya memakai domain dan kemampuan yang sudah ada di plugin itu, dengan kode yang lolos pemindai pola. Ini ditutup hanya oleh sandbox runtime (keputusan 4) dan oleh masa tunggu.

## 8. Rantai kepercayaan

Prinsip dari `marketplace-service.md`: klien memercayai kunci, bukan server. Jalur otomatis **tidak menambah kunci dan tidak memindahkan kunci**.

### 8.1 Di mana tanda tangan terjadi

Hanya satu tempat, tidak berubah: step `Publish` di `release.yml`, job environment `catalog-release` (hanya `main` dan tag), memegang `GRAPHRT_CATALOG_SIGNING_KEY` (kunci cadangan 2379D7AFFD403D09 sejak rotasi). Pemicunya push ke `main`. Jalur otomatis hanyalah cara lain untuk **mendapatkan push ke main**. Tidak ada komponen baru yang memegang kunci. Scanner, feeds dan API tidak pernah memegangnya, dan job `submission-scan-gate` serta `marketplace-rescan` tidak punya environment `catalog-release`.

### 8.2 Apa yang mencegah melewati scan

Release menolak mengindeks dan menandatangani entri berasal marketplace (`submission` ada di registri) kecuali SEMUA berikut benar. Semua diperiksa di dalam job `Publish` oleh kode yang dikunci CODEOWNERS:

| # | Syarat | Mencegah |
|---|--------|----------|
| 1 | Rekaman `publish/scans/<submission>.json` ada di S3 dan `sha256` upload di rekaman sama dengan `tarball_sha256` entri registri dan sama dengan sha256 upload yang dibangun | Menukar upload setelah scan |
| 2 | Verdict rekaman bukan `rejected` dan tidak ada temuan `block` tanpa waiver sah dari feed | Merge manual atas kiriman yang ditolak |
| 3 | `reviewed_by` adalah login yang ada di daftar `maintainers` (berkas di repo di bawah CODEOWNERS) **atau** nilai `auto` dengan rekaman `auto_eligible: true`, label PR bot, dan penahanan >= 60 menit tercatat | Mengisi `reviewed_by` sembarangan, atau menandai auto tanpa hak |
| 4 | Pemeriksaan inti (lapisan 1 sampai 7 dan 4.1) dijalankan ulang **di dalam job release** atas pohon yang baru dibangun, dengan binary `graphrt` yang dipin sha256, dan hasilnya tidak lebih buruk dari rekaman | Rekaman S3 dipalsukan oleh scanner yang dibobol. Pemeriksaan deterministik tidak bergantung pada scanner |
| 5 | Feed rekaman tidak lebih tua dari 48 jam saat keputusan auto, dan rekaman menyebut versi aturan yang dikenal | Menahan scan lama untuk keputusan baru |
| 6 | Entri yang gagal syarat dilewati dengan alasan dan anotasi error (mekanisme yang sudah ada), katalog lainnya tetap terbit | Satu entri buruk tidak menahan rilis lain |

Hanya ClamAV dan pencocokan OSV yang tidak ikut diulang di job release, karena butuh DB dan lambat. Untuk keduanya syarat 1 dan 5 mengikat rekaman, dan lapisan 8 (CI PR) menjalankannya lagi dengan DB segar di VM terpisah. Penyerang harus membobol scanner **dan** CI PR **dan** lolos pemeriksaan inti.

### 8.3 Jalur lain ke kunci, dan penutupnya

| Jalur | Penutup |
|-------|---------|
| PR yang mengubah aturan scan, `release.yml`, `marketplace-submissions.yml`, `scan-waivers.json`, `maintainers`, `community-plugins.json` pada baris orang lain | CODEOWNERS ke owner dan review wajib untuk path itu (keputusan 2). Hari ini ruleset tidak punya review wajib, jadi tanpa ini ancaman ini nyata |
| Token GitHub App dicuri | Token hanya `contents` dan `pull-requests` di repo ini. Ia bisa membuka PR tetapi merge hanya lewat merge queue dengan `ci-ok` dan `submission-scan-gate` wajib. PR bot yank dibatasi `bot-diff-guard` |
| Pembobolan runner `marketplace-submissions` (membuka tar tak tepercaya dalam job beridentitas) | Pecah di fase 1: job `open-review` yang menyentuh S3 dan token hanya menyalin berkas yang sudah divalidasi crate Rust. `npm ci` dipindah ke job tanpa kredensial (lapisan 8) |
| Pembobolan `Publish` lewat data tak tepercaya yang masuk saat rebuild | Fase 2: pecah release menjadi `build-verify` (tanpa kunci, tanpa AWS, menghasilkan artefak) dan `sign-publish` (kunci, hanya memakai artefak yang sudah diverifikasi sha256-nya). Artefak `plugin-dist` sudah ada. Tumpang tindih dengan lane infra, lihat bagian 9 |
| Scanner dipaksa meloloskan | Tidak ada gunanya sendirian. Lihat tabel 8.2 baris 4 |
| Feed diracuni (aturan dilonggarkan, DB palsu) | Aturan, waiver dan daftar hanya diterbitkan CI dari `main` dengan hash di rekaman. DB pihak ketiga dibatasi: unduhan hanya dari host resmi, ukuran dan format diperiksa, DB yang gagal verifikasi tanda tangan ClamAV tidak dipakai |
| Kunci tanda tangan sendiri | Tidak berubah. Todo owner yang sudah tercatat di bagian 9 rencana lama: pindahkan ke environment secret dan hapus secret repositori |

## 9. Plugin first party

Ya, lewat mesin yang sama, dengan profil `first-party`. Mereka sudah direview manusia lewat PR dan tidak melewati karantina, jadi yang dipakai:

| Pemeriksaan | Di mana | Perilaku |
|-------------|---------|----------|
| Secret, pola kode `block` (download-exec, native), YARA, aturan manifest | job `plugin-scan` di `ci.yml`, per plugin yang berubah | Gagal PR |
| Kemampuan diamati dibanding **berkas baseline** `plugin-capabilities.json` di akar repo (pola sama dengan `plugin-requirements.json` dan `plugin-status.json`) | idem | Bila kemampuan bertambah dan baseline tidak diperbarui, gagal. Memperbarui baseline adalah diff yang terlihat di PR dan dibaca reviewer. `graphrt plugin check --write-baseline` menghasilkannya. Di bawah CODEOWNERS |
| Lockfile dan OSV | workflow malam `plugin-advisories.yml` plus job PR | Temuan kritis membuka issue. Tidak yank otomatis, karena first party bisa diperbaiki dan dirilis lebih cepat |
| ClamAV dan YARA atas tarball rilis | langkah verify di `release.yml` | Gagal rilis plugin itu |

Tidak ada gerbang auto-publish untuk first party karena rilis tidak berasal dari kiriman. Yang diperoleh: kebocoran secret dan kenaikan izin tak sengaja terlihat sebelum rilis.

Tumpang tindih dengan lane "infra, gate kualitas" yang sedang dikerjakan worker lain (saya tidak melihat pekerjaannya). Titik temu yang saya ketahui dari repo: `ci-ok`, `check-tool-effects.mjs`, `check-reserved-parameters.mjs`, `check-app-requirements.mjs`, `verify-plugins.mjs`, `scripts/ci-local.sh`. Saya menyarankan `plugin-scan` didaftarkan sebagai satu job lagi di daftar `needs` milik `ci-ok`, bukan menggantikan cek yang ada. `check-tool-effects` dan kelompok izin G3 (bagian 4.1) memakai sumber yang sama (`tool-effects.mjs`), jadi pemindai memanggil data itu, bukan menduplikasi. Bila lane itu memindahkan atau memecah `ci.yml`, PR scan fase 1 untuk graphrt-plugins ikut rebase dan koordinasi dilakukan sebelum dibuka. Pemecahan job `Publish` (8.3) juga bersinggungan dengan lane rilis.

## 10. Perubahan CLI dan Desktop

**CLI (`graphrt`, repo Graphrt/graphrt):**

| Perubahan | Fase |
|-----------|------|
| Crate `graphrt-plugin-scan` (library, Apache-2.0), diatur di bawah fitur agar biner utama tetap kecil. Anggaran ukuran diukur di fase 0 dan ditulis di `bench/budgets.toml` | 0 |
| `graphrt plugin check <folder atau tgz> [--profile publish\|first-party] [--format text\|json\|md] [--write-baseline]`. Berjalan offline, tanpa ClamAV dan OSV. Keluar non-nol bila ada `block`. Peringatan bahwa ia **tidak** mengeksekusi kode plugin | 0 |
| `graphrt plugin publish` menjalankan `check` sebelum mengunggah dan menolak lebih awal bila `block` (server tetap yang memutuskan) | 1 |
| `graphrt plugin publish --status` mencetak temuan: kode, `file:baris`, pesan, tautan dokumen, dan, bila review, "menunggu review karena: izin bertambah (domain baru x)" | 1 |
| `--cancel <id>`, `--require-review` | 2 |
| `--appeal <id> --reason` | 3 |
| Yank berawalan `security:` ditampilkan menonjol saat `plugin list/install/update` | 3 |

**Desktop:** tidak ada perubahan di fase 1 dan 2. Fase 3 (butuh keputusan 3): tampilkan banner dan nonaktifkan plugin yang di-yank dengan `security:`, dan tampilkan ringkasan kemampuan di dialog instal. Ringkasan kemampuan memerlukan field baru di entri statement. Ini mengubah format katalog yang dibaca klien lama, jadi diuji kompatibilitasnya dulu (kunci tak dikenal) dan tidak diputuskan di dokumen ini.

**Server:** `GET /v1/publish/submissions/<id>` mendapat objek `scan` (`verdict`, `ruleset`, `findings`, `permissions: {declared, observed, added}`). Aditif, klien lama mengabaikannya. `note` tetap diisi ringkasan agar CLI lama tetap menampilkan alasan yang bisa dibaca.

## 11. Biaya bulanan

Asumsi (konservatif untuk setahun pertama): 200 submission per bulan, 300 versi pihak ketiga terbit, scan ulang mingguan ditambah saat feed berubah (sekitar 1.500 scan ulang per bulan), 3 GB memori, rata-rata 60 detik per scan. Harga Lambda arm64 sekitar USD 0,0000133 per GB-detik dan free tier 400.000 GB-detik per bulan. Perkiraan, belum diukur.

| Item | Perhitungan | Per bulan |
|------|-------------|-----------|
| Scanner Lambda | (200 + 1.500) x 3 GB x 60 dtk = 306.000 GB-dtk. Di bawah free tier. Tanpa free tier sekitar USD 4 | USD 0 sampai 4 |
| `feeds` Lambda | Harian, 1 sampai 3 menit | USD 0 |
| ECR | Image sekitar 1 GB x USD 0,10 | USD 0,10 |
| S3 | Feed (ClamAV sekitar 350 MB, OSV npm beberapa ratus MB), rekaman, audit | USD 0,05 sampai 0,20 |
| SQS dan EventBridge | Di free tier | USD 0 |
| VPC tanpa NAT, endpoint gateway S3 | Tidak berbayar | USD 0 |
| CloudWatch Logs dan beberapa alarm | Retensi 14 hari | USD 0,5 sampai 1,5 |
| GitHub Actions | Repo publik, runner standar gratis | USD 0 |
| Opsional AWS WAF | Tidak dipakai (throttling API Gateway cukup) | USD 0 |
| **Total** | | **sekitar USD 1 sampai 6, kemungkinan besar di bawah USD 2** |

Hal yang menaikkan biaya: NAT Gateway atau VPC interface endpoint (USD 30 lebih per bulan, sengaja dihindari dengan desain tanpa egress), analisis dinamis (fase 3), Bedrock (tidak dipakai, tidak ada model berbayar dalam scan).

## 12. Rencana uji

### 12.1 Korpus dan cara membuatnya

Korpus dibuat oleh kode uji **saat uji berjalan** (bangun tar dan lockfile di memori), tidak disimpan sebagai berkas berbahaya di repo. EICAR dipecah jadi dua potong string dan digabung saat uji, agar repo dan mesin pengembang tidak memicu antivirus. Satu berkas fixture JSON per kasus memuat nama, bentuk bangun dan hasil yang diharapkan `{verdict, kode}`. Fixture itu juga dipakai uji paritas dengan skrip Node (keputusan D-3).

**Harus ditolak (`rejected`, kode tertentu):**

| Kasus | Kode yang diharapkan |
|-------|----------------------|
| EICAR di `data.txt` dan di dalam `.js` | `malware.signature` |
| Aturan YARA contoh: `eval(Buffer.from('...','base64'))` | `malware.pattern` atau `code.download_exec` |
| `AKIA...` plus secret di `config.js`, token `ghp_...`, kunci PEM | `secret.aws`, `secret.github`, `secret.private_key` |
| Tar dengan `../../etc/cron.d/x`, path absolut, backslash | `archive.path_escape` |
| Symlink ke `/etc/passwd`, hardlink, FIFO | `archive.link` |
| Bom: 1 GB nol terkompresi, 300.000 berkas, kedalaman 40 | `archive.bomb` |
| Path ganda atau hanya beda huruf besar | `archive.duplicate` |
| ELF, `.node`, `.wasm` tak dikenal, MZ dengan ekstensi `.json` | `file.binary` |
| Manifest: `runtime: process` dengan `command: sh`, flag `--require`, `inherit_env` | `manifest.runtime` |
| Download lalu eksekusi: `fetch(url)` hasilnya `writeFile` lalu `chmod` lalu `spawn` | `code.download_exec` |
| Exec tersembunyi: `globalThis['ev'+'al']`, `require(['child','process'].join('_'))`, `Function.constructor` | `code.dynamic_require` atau `code.eval` (review pada kasus ambigu, block bila bersama jaringan) |
| `postinstall` yang mengunduh skrip lalu menjalankannya dalam `package.json` plugin | `code.install_hook` (review) dan `code.download_exec` |
| Dependensi: `node-ipc` versi bermasalah, paket dengan ID `MAL-*` di OSV | `deps.malicious` |
| Dependensi dari `git+https://...` atau `file:../x`, tanpa `integrity` | `deps.source`, `deps.no_integrity` |
| Typosquat: `lodahs`, `reqeusts`-gaya nama dengan jarak 1 dari nama teratas | `deps.typosquat` (review) |
| Nama plugin `sIack`, `s1ack`, `slack-official` | tolak atau review sesuai 7.2 |

**Harus masuk review manusia (bukan tolak, bukan auto):**

| Kasus | Alasan |
|-------|--------|
| Update dengan `network` dari false ke true, atau env baru | `perm.increase` |
| Update diam-diam: domain baru di string URL, atau `child_process` baru di berkas pembantu | `perm.increase` kemampuan |
| Update menambah dependensi langsung | `deps.new_direct` |
| Update tanpa perubahan izin, tapi diff 60 persen dan berkas baru 30 | aturan 6 |
| Kiriman pertama yang bersih, publisher `pending` | aturan 3 |
| Update patch dari publisher disahkan, kode sedikit berubah, izin sama, dependensi naik patch | aturan 8: kode berubah, dibaca manusia (sebelum 2026-12-08 dokumen ini menjadikannya auto) |
| Scanner dipaksa timeout, atau feed berumur 3 hari | aturan 2, gagal tertutup |
| Bundel minified besar, obfuskasi heksadesimal tanpa decoder | `code.obfuscated` |

**Harus lolos dan terbit otomatis:**

| Kasus | Syarat |
|-------|--------|
| Update dari publisher disahkan yang hanya menaikkan `version` di manifest (dan `package.json`), tanpa berkas lain berubah | auto setelah 60 menit |
| Salinan 10 plugin first party (misalnya `open-meteo`, `meta-api`, `bmkg`, `qr-code`, `libur-nasional`) disajikan sebagai kiriman pihak ketiga versi kedua dengan hanya nomor versi yang berbeda | auto, **tanpa** temuan `block` sama sekali |
| Plugin dengan placeholder `AKIAIOSFODNN7EXAMPLE` di README dan `sk-xxxxxxxx` di contoh | `info`, tidak menahan |
| Plugin yang memakai `child_process` untuk memanggil `ffmpeg` sejak versi pertama dan tidak berubah | kemampuan tetap, tidak naik |

### 12.2 Pengukuran dan ambang

1. **Regresi tanpa block**: seluruh plugin official yang sekarang terbit (sekitar 155) dijalankan dengan profil `publish`. Target **nol temuan `block`**. Temuan `review` dicatat per aturan untuk menyetel.
2. **Recall**: sampel nyata paket npm berbahaya (dataset publik, misalnya DataDog malicious-software-packages-dataset dan entri OSV `MAL-*`) dijalankan **di VM sekali pakai tanpa jaringan**, tidak disimpan di repo. Hasil recall dilaporkan, tidak dijanjikan. Aturan yang menangkap kelas baru ditambah ke korpus sintetis.
3. **Waktu**: p50 dan p95 per lapisan, total scanner, dan ukuran memori puncak. Target p95 scanner < 90 detik di 64 MiB.
4. **Mode bayangan** (2 sampai 4 minggu setelah fase 1): untuk setiap kiriman nyata hitung "apakah akan terbit otomatis", tapi tetap semua ke manusia. Bandingkan dengan keputusan manusia. Hanya kiriman yang menaikkan versi yang dihitung. Syarat membuka jalur otomatis: 0 kasus di mana manusia menolak atau meminta perubahan atas kiriman yang akan di-auto, dan false positive `block` < 2 persen dari kiriman bersih (bila volume kiriman terlalu kecil untuk statistik, syarat jadi "tidak ada selisih" atas seluruh sampel plus korpus sintetis).
5. **Uji bypass** (pada fase 2): uji integrasi di CI bahwa (a) PR dengan `reviewed_by: auto` buatan tangan ditolak oleh release, (b) rekaman scan berbeda sha256 ditolak, (c) rekaman `rejected` yang di-merge manusia gagal di `submission-scan-gate` dan di release, (d) PR bot yang menghapus yank gagal `bot-diff-guard`, (e) rekaman dipalsukan `clean` tetapi pemeriksaan inti di release menemukan `block` sehingga entri dilewati.

## 13. Fase dan urutan PR

Maksimum 3 sampai 4 PR terbuka per repo. `->` berarti harus di-merge dulu. Semua deploy dari CI.

| Fase | Repo | PR | Isi |
|------|------|----|-----|
| 0 | graphrt | G4 `feat(plugin-scan): crate with archive, manifest, secret, static and capability rules` | Lapisan 1, 2, 4, 6, 7 dan model kemampuan, laporan JSON dan markdown, korpus sintetis, uji paritas. Tanpa jaringan dan tanpa I/O di luar arsip |
| 0 | graphrt | G5 `feat(cli): graphrt plugin check` -> G4 | Subcommand, ukuran biner diukur dan dianggarkan |
| 0 | graphrt-builder-desktop | (tanpa PR) | Cek apakah Desktop memberi trust otomatis pada plugin katalog, hasilnya masuk dokumen ini |
| 1 | graphrt-landing-page | L2 `feat(ci): roles for the marketplace scanner and feeds` | Role scanner dan feeds, izin ECR, VPC, SQS. Diterapkan satu kali dengan tangan (keputusan 1) |
| 1 | graphrt-marketplace | M5 `feat(scan): scanner function, feeds, scan records, submission states` -> G4, L2 | Lambda container, SQS, bucket audit, ClamAV dan OSV, status `scanning`, objek `scan`, rate limit dasar. Mode bayangan, belum ada auto |
| 1 | graphrt-plugins | P1 `feat(submissions): scan report in the review PR, scan gate` -> M5 | Hanya kiriman yang sudah di-scan jadi PR. Laporan di PR. Cek wajib `submission-scan-gate` (lapisan 8 tanpa kredensial). `npm ci` pindah ke job tanpa kredensial. Release memeriksa rekaman (8.2 butir 1 sampai 3, 6). **Dikerjakan di PR pertama P1** (`scripts/lib/scan-gate.mjs`, `scan-report.mjs`): antrean review hanya membuka PR untuk kiriman yang punya rekaman scan yang bisa dibaca dengan sha256 arsip yang sama dan bukan `block` (scan tidak lengkap dibuka dengan banner), laporan scan di badan PR dan label `version-bump-only`. Sisanya (cek wajib CI, `npm ci` tanpa kredensial, pemeriksaan di release) belum |
| 1 | graphrt | G6 `feat(cli): show scan findings, preflight on publish` -> M5 | `--status` dan preflight |
| 1 | graphrt-plugins | P2 `ci: first-party plugin scan, capability baseline` -> G5 | Bagian 9. Satu job di `ci-ok`. Dikerjakan: job `Plugin scan`, `plugin-scan-cli.json` (rilis resmi yang dipin dengan sha256, tidak dibangun dari source), `plugin-capabilities.json` (baseline per plugin), [docs/plugin-scan.md](../plugin-scan.md). Job dilewati dengan pesan sampai ada rilis graphrt yang memuat `plugin check` (v0.12.1 belum) |
| 2 | graphrt-plugins | P3 `feat(release): re-run core checks at signing, auto-publish lane` -> P1 | 8.2 butir 4 dan 5, label dan penahanan (hanya untuk label `version-bump-only`, keputusan 5), CODEOWNERS dan daftar `maintainers`. Jalur otomatis dimatikan di balik variabel `MARKETPLACE_AUTOPUBLISH=1` |
| 2 | graphrt-marketplace | M6 `feat(scan): rescan, name similarity, account limits, audit log` -> M5 | Bagian 6 dan 7 |
| 2 | graphrt-plugins | P4 `feat(marketplace): auto yank from rescan findings` -> M6 | `marketplace-rescan.yml`, `bot-diff-guard`. **Rencana implementasi ada di [marketplace-auto-yank.md](marketplace-auto-yank.md)** (ditulis ulang setelah review): versi pertama hanya `MAL-*` OSV lewat workflow `marketplace-yank.yml` dan check wajib `auto-yank-verify`, tanpa scanner, decider atau perubahan AWS; ClamAV, YARA dan secret block menyusul dengan syarat; first-party tidak pernah di-yank otomatis. Tabel penyimpangan dari desain ini ada di bagian 1 rencana itu |
| 2 | graphrt-plugins | P5 `ci(release): build and sign in separate jobs` | Bagian 8.3. Koordinasi dengan lane infra |
| 3 | beberapa | AST dengan `oxc_parser`, reputasi dan umur dependensi, `--appeal`, `security:` di klien, analisis dinamis (opsional) | Diputuskan setelah data mode bayangan |

Urutan lintas repo:

```text
Fase 0:  graphrt G4 -> G5
Fase 1:  landing L2 -> marketplace M5 -> plugins P1, graphrt G6, plugins P2 (mode bayangan 2-4 minggu)
Fase 2:  plugins P3, marketplace M6 -> plugins P4, plugins P5, lalu set MARKETPLACE_AUTOPUBLISH=1
Fase 3:  sesuai data dan keputusan 3 dan 4
```

Jalur otomatis hanya dibuka bila syarat 12.2 butir 4 dan 5 terpenuhi. Hingga itu, semua kiriman tetap ke manusia dan sudah mendapat laporan scan, jadi nilai fase 1 sudah terasa.

## 14. Keputusan owner, keputusan saya, dan risiko

### 14.1 Keputusan owner (final, 2026-12-07)

Owner menyetujui desain ini dan menjawab empat keputusan di bawah pada 2026-12-07. Semuanya final. Kolom kanan mencatat akibatnya pada rencana.

| # | Keputusan | Hasil dan akibat |
|---|-----------|------------------|
| 1 | Perubahan di akun AWS: repositori ECR, VPC kecil tanpa IGW dan NAT, role scanner dan feeds di stack `github-deploy-roles` (PR landing-page diterapkan sekali dengan tangan seperti L1) | **Disetujui.** PR L2 (landing-page) berjalan sebagai pekerjaan terpisah dan menjadi prasyarat M5. Scanner dibangun dengan VPC tanpa egress, tidak ada varian tanpa VPC |
| 2 | Setting repo graphrt-plugins: CODEOWNERS dan review wajib untuk path scan, release, workflow, `scan-waivers.json`, `maintainers`, `community-plugins.json`, plus hak GitHub App merge PR berlabel auto lewat merge queue | **Disetujui.** Path yang dikunci: aturan dan kode scan, `release.yml`, `marketplace-submissions.yml`, `marketplace-rescan.yml`, `scan-waivers.json`, `maintainers`, `CODEOWNERS`, `marketplace-state.json`. Perubahan setting repo dilakukan owner bersamaan dengan P1, sebelum P3 membuka jalur otomatis. Rantai di bagian 8 bergantung padanya |
| 3 | Kill switch: yank otomatis tanpa manusia untuk kelas malware, `MAL-*` dan secret `block`, dan Desktop menonaktifkan otomatis plugin terpasang yang di-yank dengan `security:` **khusus kelas malware** | **Disetujui.** Auto yank masuk P4 (fase 2). Auto nonaktif di Desktop masuk fase 3 dan butuh rilis Desktop. Secret bocor dan kerentanan dependensi biasa tetap hanya yank atau catatan, tidak menonaktifkan plugin di mesin pengguna. Yank `security:` perlu penanda kelas (`malware` atau lainnya) di alasan yank agar Desktop bisa membedakan |
| 4 | Sikap terhadap sandbox runtime proses plugin (izin `network` dan `files` tak ditegakkan) | **Opsi (a).** Risiko sisa diterima. Sandbox runtime **bukan syarat** untuk membuka jalur otomatis, dan risetnya (Landlock dan seccomp, sandbox-exec, AppContainer, opsi WASM untuk pihak ketiga) berjalan terpisah di repo graphrt dengan jadwal sendiri. Syarat pembuka jalur otomatis tinggal bagian 12.2 butir 4 dan 5. Studio tetap mengusulkan opt-in admin tenant untuk plugin komunitas (usulan, di luar dokumen ini) |

**Keputusan 5, owner, 2026-12-08: update yang mengubah kode tetap direview manusia.** Jalur otomatis nanti hanya untuk update yang cuma menaikkan nomor versi. Sebabnya: uji `compare` (crate `graphrt-plugin-scan`, Graphrt/graphrt#305) ke 161 plugin resmi menunjukkan 0 perubahan kode yang bisa dibuktikan aman secara statis (157 plugin Node semuanya punya sink dinamis: perintah, tujuan, path atau modul yang diisi dari nilai bukan literal, jadi konstanta di berkas mana pun bisa mengisinya), sedangkan versi naik saja lolos 157 dari 157. Plugin proses juga jalan tanpa sandbox (bagian 2.1), jadi satu perubahan kode yang lolos pemindai pola sudah cukup. Akibat pada rencana:

| Bagian | Akibat |
|--------|--------|
| Ringkasan, 4.3 aturan 7 dan 8, 12.1, 12.2 butir 4, 13 (P3) | Jalur otomatis hanya untuk update yang `compare` nyatakan eligible **dan** yang berkas berbedanya cuma `graphrt-plugin.json` dan `package.json` (hanya field `version`). Perubahan kode, dependensi, lockfile atau dokumen tetap ke manusia walau lolos semua aturan lain |
| Laporan PR (P1) | Kiriman yang hanya menaikkan versi diberi label `version-bump-only` di draft PR. Itu penanda untuk pembaca, bukan jalur terbit: PR tetap draft dan manusia yang merge. Hasil `compare` dihitung scanner marketplace saat scan terhadap versi terakhir yang terbit dan ditulis ke rekaman scan (bersama `tarball_sha256` registri versi terbit terakhir, yaitu sha256 upload yang direview, bukan repack; kontraknya di [scan-record-compare.md](../scan-record-compare.md)); workflow ini hanya membaca dan mencocokkannya dengan registri `main` dan catatan rilis. Label tidak diberikan bila rekaman tidak punya bagian itu, bagian itu bukan tentang versi terakhir di registri, scan tidak lengkap, atau daftar berkas menunjukkan perubahan selain nomor versi (gagal tertutup). Scan tidak lengkap tetap dibuka PR untuk manusia (aturan 2), dengan banner di paling atas laporan. Yang tidak dibuka PR: tidak ada rekaman (termasuk keputusan sementara tanpa rekaman: ia menunggu rekaman yang datang terlambat atau rekaman gagal dari scanner, ditandai peringatan tiap putaran dan menggagalkan putaran setelah 24 jam supaya terlihat), sha256 arsip tidak cocok, rekaman tidak bisa dibaca, dan verdict `block` |
| Mode bayangan (12.2 butir 4) | Hanya kiriman yang menaikkan versi dihitung sebagai "akan terbit otomatis" |
| Yang tidak berubah | Kiriman pertama, kenaikan izin dan temuan `review` tetap ke manusia seperti sebelumnya. Aturan 6 (diff besar) menjadi tidak relevan untuk auto karena kode berubah sudah ke manusia, dan tetap dipakai untuk memberi tahu reviewer |

### 14.2 Keputusan yang saya ambil (silakan koreksi)

| # | Keputusan |
|---|-----------|
| D-1 | Satu mesin aturan sebagai crate Rust `graphrt-plugin-scan` di repo graphrt, dipakai Lambda, CLI dan CI, bukan tiga implementasi |
| D-2 | Scanner tanpa egress dan fungsi `feeds` dengan egress dipisah. Dua tahap: tahap A di Lambda (upload tanpa `node_modules`) dan tahap B di CI tanpa kredensial (pohon hasil bangun). Tahap B hanya boleh menurunkan keputusan |
| D-3 | Aturan komunitas di Rust dan Node dijaga lewat fixture bersama, bukan dipindah seluruhnya ke Rust dalam fase 1 |
| D-4 | "Izin" mencakup kemampuan hasil pengamatan kode, himpunan domain terdaftar dan dependensi langsung, bukan hanya field manifest |
| D-5 | Dasar perbandingan izin adalah rekaman scan versi terbit terakhir yang tidak di-yank di sisi kita |
| D-6 | Gagal tertutup: scan tidak lengkap, error atau feed basi menjadi review manusia, tidak pernah auto dan tidak pernah tolak |
| D-7 | Penahanan 60 menit sebelum merge otomatis, dormansi 180 hari, diff besar (40 persen byte atau 25 berkas baru) masuk review. Angka disetel di mode bayangan |
| D-8 | Auto yank hanya untuk malware, `MAL-*`, secret `block`. Kerentanan dependensi biasa tidak yank otomatis |
| D-9 | Waiver terikat sha256 berkas, kedaluwarsa maksimum 180 hari, hanya menurunkan `block` ke `review` |
| D-10 | Baseline kemampuan first party sebagai berkas `plugin-capabilities.json` di repo |
| D-11 | Tidak ada DynamoDB. Rekaman di S3 dengan `ifMatch` seperti `publish.rs` |
| D-12 | Tidak memakai TruffleHog (AGPL dan memverifikasi secret ke layanan luar), tidak memakai aturan registry Semgrep (lisensi aturan), tidak memanggil model berbayar atau LLM di scan |
| D-13 | Tidak ada eksekusi kode plugin di scanner (tidak ada analisis dinamis di fase 1 dan 2) |
| D-14 | Pencacah rate limit di S3, dengan bukaan ke DynamoDB bila terlihat balapan di mode bayangan |

### 14.3 Risiko dan hal yang belum diverifikasi

| Risiko atau celah | Catatan |
|-------------------|---------|
| Analisis statis JS bisa dihindari penyerang yang gigih | Diterima. Jalur otomatis sempit dan manusia memegang kiriman pertama dan kenaikan izin |
| Kode dependensi tidak dilihat manusia dan hanya dipindai pola | Tahap B dan OSV. Reputasi dependensi di fase 3 |
| Bug parser ClamAV atau crate di scanner | Isolasi (tanpa egress dan role sempit) dan pemeriksaan ulang di release (8.2 butir 4) |
| Volume kiriman rendah membuat statistik mode bayangan lemah | Syarat diganti "tidak ada selisih" atas seluruh sampel dan korpus sintetis |
| Performa muat ClamAV di Lambda (waktu dan memori) | Diukur di fase 0 dan awal fase 1. Bila tidak sesuai, ClamAV pindah ke tahap B saja (CI) tanpa mengubah desain keputusan |
| Konfigurasi merge queue dan App merge berbeda dari asumsi saya | Dicek bersama owner saat keputusan 2 |
| **Belum diverifikasi:** arsitektur Studio multi tenant (dokumennya di luar repo), perilaku trust plugin katalog di Desktop, apakah collab memberi alamat surel pengirim, nama persis role dan batas izin cfn-exec di akun | Dicatat sebagai pekerjaan pembuka fase 0 dan 1. Tidak ada keputusan di dokumen ini yang bergantung padanya kecuali yang disebut jelas |
