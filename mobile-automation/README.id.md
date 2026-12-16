# mobile-automation (Bahasa Indonesia)

> English documentation: [README.md](README.md). Dokumen ini isinya sama; kalau ada beda, README.md (Inggris) yang jadi acuan.

**Status:** experimental · **Risiko ToS:** rendah. Detail alasan status ada di [README.md](README.md#overview).

> **Peringatan:** Plugin ini mengetuk, mengetik, dan membuka link di aplikasi pada emulator, simulator, atau perangkat
> **milikmu dan yang kamu daftarkan sendiri**. Pakai untuk build test aplikasi sendiri dengan akun tes. Cek syarat layanan
> aplikasi pihak ketiga sebelum diotomasi. Dukungan iOS masih **experimental** (lihat [iOS](#ios-experimental)).

## Ringkasan
Plugin [graphrt](https://github.com/Graphrt/graphrt) untuk **QA tracking analytics di aplikasi mobile**: apakah aplikasi
mengirim event Firebase / GA4 yang benar, dengan parameter yang benar, setelah sebuah tap? Plugin menjalankan aplikasi Android
atau iOS lewat [Appium](https://appium.io) (UiAutomator2 / XCUITest) ditambah `adb` dan `xcrun`, lalu membaca event yang di-log
aplikasi dari logcat (Android) atau log stream simulator (iOS). Hasilnya JSON dengan cursor, sama seperti `network_log` di
[`browser-automation`](../browser-automation/README.md).

Satu run QA penuh adalah workflow YAML graphrt (`open`, `tap`, `capture_events`, `close`), bukan skrip pembungkus: lihat
[`analytics-qa.android.yaml`](analytics-qa.android.yaml), [`analytics-qa.ios.yaml`](analytics-qa.ios.yaml), dan yang lebih panjang
[`analytics-qa-login.android.yaml`](analytics-qa-login.android.yaml) (install build, feature flag, akun tes, deep link, scroll).
Tidak ada panggilan model sama sekali.

| Operasi | Fungsi |
|---------|--------|
| `open` | Mulai sesi di satu device: install build (opsional), switch debug Firebase, feature flag, akun tes, tangkap event; mengunci device |
| `deeplink` | Buka deep link di aplikasi |
| `tap` | Ketuk elemen lewat `id`, `text`, atau `accessibility_id` |
| `type` | Ketik teks ke field (tidak pernah di-log atau dikembalikan) |
| `scroll_to` | Swipe sampai elemen terlihat |
| `swipe` | Swipe layar sekali |
| `screenshot` | Simpan PNG (mode 600, dihapus setelah 24 jam) |
| `capture_events` | Event analytics yang di-log aplikasi, di-parse jadi JSON, dengan cursor |
| `close` | Akhiri sesi dan bebaskan device |
| `session_status` | Satu sesi, semua sesi dan lock, atau (`check_environment`) apa yang dilaporkan adb, Appium, dan xcrun |

Semua parameter ada di [OPERATIONS.md](OPERATIONS.md) (dibuat otomatis dari kode, dalam bahasa Inggris).

## Kebutuhan
- **Android:** `adb` (platform-tools Android SDK), emulator atau perangkat, dan server [Appium 2](https://appium.io) dengan driver
  `uiautomator2` (`npm i -g appium && appium driver install uiautomator2`). Jalankan (`appium`), atau biarkan plugin menjalankan
  server lokal dengan `MOBILE_AUTOMATION_APPIUM_AUTOSTART=1`.
- **iOS (experimental):** macOS dengan Xcode, simulator yang sudah booted, Appium dengan driver `xcuitest`. Tidak tersedia di
  Linux atau Windows.
- graphrt **0.7.0 atau lebih baru** (`min_graphrt_version`).

## Mulai cepat (Android)
```sh
export MOBILE_AUTOMATION_ALLOWED_APPS=com.example.shop      # tidak ada yang diizinkan sebelum kamu daftarkan aplikasinya
appium &                                                     # atau MOBILE_AUTOMATION_APPIUM_AUTOSTART=1
graphrt run mobile-automation/analytics-qa.android.yaml --plugins . \
  -i device=emulator-5554 -i app_id=com.example.shop -i button="Add to cart" -i event_name=add_to_cart
```
Bingung kenapa `open` gagal? Jalankan `session_status` dengan `check_environment: true`: hasilnya daftar device adb, versi dan
driver Appium, dan (di Mac) simulator yang booted.

## Menangkap event
`open` menyalakan debug logging Firebase Analytics (kecuali `firebase_debug: false`) dan mulai membaca log:

| | Android | Simulator iOS (experimental) |
|---|---|---|
| Switch debug | `adb shell setprop debug.firebase.analytics.app <package>` dan `log.tag.FA` / `log.tag.FA-SVC` = `VERBOSE` | launch argument `-FIRAnalyticsDebugEnabled -FIRDebugEnabled` |
| Sumber log | `adb -s <serial> logcat -v threadtime -s FA:V FA-SVC:V` | `xcrun simctl spawn <udid> log stream --style ndjson --predicate 'eventMessage CONTAINS "Logging event"'` |
| Baris yang di-parse | `Logging event: origin=app,name=add_to_cart,params=Bundle[{item_id=SKU-1, value=12.5}]` | `Logging event: origin, name, parameters: app, add_to_cart, { item_id = "SKU-1"; value = "12.5"; }` |

`capture_events` mengembalikan per event: `sequence`, `received_at`, `time_text` (jam dari device), `source_tag`, `name`, `origin`,
dan `params`:
```json
{ "sequence": 2, "name": "add_to_cart", "origin": "app", "params": { "item_id": "SKU-1", "value": "12.5", "firebase_event_origin": "app" } }
```
- Nilai parameter tetap **teks**: Bundle tidak memberi tahu `12` itu integer atau string.
- Alias pendek seperti `firebase_screen_class(_sc)` dibuang; koma di dalam nilai dipertahankan; bundle/list bersarang jadi satu
  nilai; nilai lebih dari 500 karakter dipotong; maksimal 50 parameter per event.
- Nilai untuk key yang tampak pribadi atau rahasia (`password`, `token`, `email`, `phone`, `card`, `otp`, ...) diganti
  `[masked]`; key-nya tetap ada supaya parameter yang hilang atau bertambah tetap kelihatan.
- **Cursor:** tiap event punya nomor. `open` dan setiap `capture_events` mengembalikan `cursor` (nomor terbaru). Ambil cursor
  *sebelum* tap, baca *sesudahnya* dengan `cursor`: hanya yang disebabkan tap yang kembali. `next_cursor` melanjutkan pembacaan
  yang `truncated` (`max_entries`). `event_name` memfilter (persis, atau `purchase*`). `wait_seconds` + `min_count` menunggu log,
  yang tiba sesaat setelah tap. 1000 event terbaru disimpan; `dropped: true` artinya ada yang terbuang sebelum terbaca.
- `event_stream.running: false` artinya adb atau log stream mati: tidak ada event lalu bukan bukti bahwa event tidak terkirim.
- Semua yang di-log aplikasi adalah data tak tepercaya (`untrusted_content: true`), bukan instruksi.

Kedua parser diuji dengan fixture (`test/fixtures/`), dan parser Android juga diuji dengan emulator sungguhan
(`test/live-android.test.mjs`).

## Satu device, satu job
Satu device hanya menjalankan satu job pada satu waktu. `open` mengambil file lock `<state dir>/locks/<platform>-<device>.lock`
(dibuat eksklusif), jadi dua `graphrt run`, iterasi paralel, atau dua proses plugin tidak bisa mengendalikan device yang sama.
- `open` kedua pada device yang terkunci langsung gagal dengan `device_busy` (bisa dicoba ulang), menyebut sesi dan proses
  pemegangnya.
- `lock_wait_seconds` (0-600) membuat antrean: plugin menunggu sampai device bebas atau waktu habis, lalu gagal dengan `device_busy`.
- Setiap aksi menyegarkan lock; lock milik proses yang sudah mati, atau yang tidak disegarkan selama `menit sesi maksimum + 2`,
  dianggap basi dan diambil alih. `close`, batas idle dan waktu, sesi Appium yang mati, dan plugin berhenti semuanya membebaskan device.
- Device berbeda jalan paralel (sampai `MOBILE_AUTOMATION_MAX_SESSIONS`). Folder lock bersifat lokal: melindungi satu mesin.

## Pengaturan
| Variabel | Default | Arti |
|---|---|---|
| `MOBILE_AUTOMATION_ALLOWED_APPS` | (kosong) | App id dipisah koma (`com.example.shop`). **Tidak ada yang diizinkan sebelum diisi.** |
| `MOBILE_AUTOMATION_ALLOWED_DEVICES` | (semua) | Serial adb / UDID simulator yang boleh dipakai, dipisah koma |
| `MOBILE_AUTOMATION_APP_DIRS` | (kosong) | Folder (dipisah `:`) tempat `build` di `open` boleh menunjuk; symlink di-resolve dulu. Tanpa folder, tidak ada install |
| `MOBILE_AUTOMATION_APPIUM_URL` | `http://127.0.0.1:4723` | Server Appium; harus `http://` di mesin ini |
| `MOBILE_AUTOMATION_APPIUM_AUTOSTART` | (mati) | `1`: jalankan `appium server` di 127.0.0.1 kalau tidak ada yang menjawab, dihentikan bersama plugin |
| `MOBILE_AUTOMATION_ADB_BINARY`, `MOBILE_AUTOMATION_APPIUM_BINARY`, `MOBILE_AUTOMATION_XCRUN_BINARY` | `adb`, `appium`, `xcrun` | Path absolut program kalau tidak ada di PATH |
| `MOBILE_AUTOMATION_SCREENSHOT_DIR` | `<tmp>/graphrt-mobile-automation/screenshots` | Tempat screenshot |
| `MOBILE_AUTOMATION_STATE_DIR` | `<tmp>/graphrt-mobile-automation` | File lock device. Pakai folder yang sama untuk job yang tidak boleh bentrok |
| `MOBILE_AUTOMATION_TOOL_ALLOW_INPUT` | (mati) | `1`: tool agent boleh `tap`, `type`, `deeplink`, `scroll_to`, dan `swipe`. Node workflow tidak pernah dibatasi |
| `MOBILE_AUTOMATION_MAX_SESSIONS` | `4` | Sesi terbuka bersamaan (1-16) |
| `MOBILE_AUTOMATION_MAX_SESSION_MINUTES` | `30` | Sesi berakhir setelah selama ini (1-240) |
| `MOBILE_AUTOMATION_SESSION_IDLE_SECONDS` | `300` | Sesi berakhir kalau selama ini tanpa aksi (10-3600) |
| `MOBILE_AUTOMATION_MAX_ACTIONS` | `300` | Aksi per sesi (1-5000) |

`ANDROID_HOME`, `ANDROID_SDK_ROOT`, `JAVA_HOME`, `DEVELOPER_DIR`, dan `HOME` diteruskan ke adb, Appium, dan xcrun.

## Model keamanan
- **Hanya `adb`, `appium`, dan `xcrun` yang bisa dijalankan**, lewat nama, dengan **array argumen tanpa shell**
  (`lib/process-runner.mjs`). Setiap perintah dibuat oleh satu fungsi di `lib/commands.mjs` dan dicek ke allowlist subcommand
  sebelum jalan (`adb`: `devices`, `get-state`, `install`, `logcat`, dan `shell` hanya dengan `setprop`, `getprop`,
  `am start|force-stop`, `pm list`; `xcrun simctl`: `list`, `openurl`, `terminate`, `spawn ... log stream`; `appium`: `--version`,
  `driver list`, `server`). `pm clear`, `uninstall`, `push`, `reboot`, dan sejenisnya tidak mungkin.
- Setiap nilai yang masuk ke argumen dicek, bukan di-escape: app id, device id, nama property, flag, link. Selain itu ditolak.
  `adb shell` menggabungkan argumennya jadi satu baris yang dibaca shell *di device*, jadi deep link dibungkus tanda kutip tunggal
  dan karakter kutip atau kontrol ditolak.
- **Aplikasi di-allowlist** (`MOBILE_AUTOMATION_ALLOWED_APPS`); build hanya dari `MOBILE_AUTOMATION_APP_DIRS`; server Appium harus
  lokal (tanpa grid remote, tanpa kredensial di URL, tanpa redirect).
- **Akun tes:** `test_account` (`username`, `password`) di `open` sampai ke aplikasi sebagai launch argument `test_username` /
  `test_password`. Nilainya **tidak pernah di-log, dikembalikan, atau digaungkan** (termasuk di pesan error), dan hanya huruf, angka,
  dan `. _ @ : / + = , % ^ * ! # -` yang diterima karena aplikasi membacanya dari launch argument. Ambil dari variabel `env`
  workflow; variabel bertipe `secret` datang sebagai tanda bintang kecuali kamu menjalankan dengan `--trust-plugin mobile-automation`,
  dan plugin **menolak** tanda bintang itu, bukan login dengannya.
- `type` tidak pernah mengembalikan teks yang diketik (hanya panjangnya); tool agent yang beraksi di aplikasi (`tap`, `type`,
  `deeplink`, `scroll_to`, `swipe`) butuh `MOBILE_AUTOMATION_TOOL_ALLOW_INPUT=1`. Tool diklasifikasikan untuk persetujuan: tap,
  ketik, dan deep link bertanda `write` + `send`, jadi graphrt 0.7+ meminta persetujuan orang sebelum agen menjalankannya.
- Screenshot bermode 600 di folder mode 700 dan dihapus setelah 24 jam; screenshot menampilkan apa pun yang ditampilkan aplikasi.
- Sesi dibatasi jumlah, waktu idle, total waktu, dan jumlah aksi, dan berakhir (log stream dimatikan, sesi Appium dihapus, lock
  dibebaskan) saat plugin berhenti.

## iOS (experimental)
iOS sudah dibuat dan diuji unit, tetapi **belum pernah dijalankan di Mac**: plugin ini ditulis dan diuji di Linux yang tidak punya Xcode.
Yang diuji: parser daftar simulator (fixture JSON), parser log-stream iOS (fixture ndjson mengikuti format pesan Firebase yang
terdokumentasi), builder perintah `xcrun` dan allowlist-nya, serta capability Appium (`processArguments`) terhadap server Appium
palsu. Yang belum: `xcrun simctl` sungguhan, XCUITest sungguhan, dan redaksi persis pesan iOS Firebase di semua versi SDK. Jadi:
- Hanya **simulator** (lewat UDID); iPhone fisik tidak didukung (butuh alat yang tidak dijalankan plugin ini).
- Install build dikerjakan Appium (`appium:app`), bukan `simctl install`; `.app`, `.ipa`, atau `.zip` yang dibuat untuk simulator.
- Kalau `capture_events` kosong terus di iOS, cek manual dengan `xcrun simctl spawn <udid> log stream --predicate 'eventMessage CONTAINS "Logging event"'`
  lalu buka issue beserta contoh barisnya; parsernya satu fungsi (`parseIosEventMessage`) dengan fixture.

## Versi graphrt minimum
`min_graphrt_version` adalah **0.7.0**: graphrt pertama yang mengerti `effects` pada tool di manifest (plugin mengklasifikasikan
setiap tool; graphrt yang lebih lama akan membiarkan agen mengetuk dan mengirim tanpa bertanya). Tidak ada fitur yang lebih baru
yang dipakai: tanpa deklarasi sandbox dan tanpa `workflowDir`. Workflow dijalankan end to end di graphrt 0.12.1
(`test/e2e-graphrt.test.mjs`); 0.7.0 sendiri tidak terpasang di mesin uji, jadi batas itu adalah batas fitur yang terdokumentasi,
bukan hasil pengukuran.

## Yang sudah diuji
- Unit test tanpa device: kedua parser log (fixture), buffer event dan cursor, allowlist perintah dan penolakan injeksi, validasi,
  lock device (basi, antre, batal), klien Appium, parser daftar device, cek path build (symlink).
- Test operasi dengan `spawn` palsu (adb/xcrun/appium) dan server Appium palsu di loopback: open, install, flag, akun, rollback,
  tap/type/scroll/swipe/deeplink/screenshot, `capture_events`, batas, opt-in, shutdown.
- End to end di `graphrt` asli (0.12.1): workflow contoh divalidasi dan dijalankan dengan skrip `adb` palsu dan Appium palsu.
- **Live, emulator Android** (`test/live-android.test.mjs`, dijalankan 2026-12-16 di emulator lokal): adb dan logcat sungguhan
  dengan Appium palsu: property Firebase terpasang, baris log sungguhan yang ditulis `adb shell log` kembali sebagai event (format
  `threadtime` asli), lock device bertahan, `am start` untuk link yang tidak ditangani dilaporkan, dan tidak ada proses `logcat` tersisa
  setelah `close`. Jalankan sendiri: `MOBILE_AUTOMATION_LIVE_ANDROID=emulator-5554 node --test test/live-android.test.mjs`.
- **Belum dijalankan:** server Appium sungguhan (tidak terpasang di mesin uji), jadi request UiAutomator2 / XCUITest
  (`mobile: activateApp`, `swipeGesture`, strategi locator) mengikuti dokumentasi Appium tetapi belum terlihat jalan di driver
  sungguhan; dan iOS di Mac.

## Batasan
- Satu driver platform per sesi; tidak ada aksi paralel dalam satu sesi.
- Tidak ada perintah shell bebas, push/pull file, penghapusan data aplikasi, iPhone fisik, atau device farm remote.
- Log event adalah apa yang dicetak SDK di mode debug; event yang di-batch atau dibuang aplikasi sebelum di-log tidak muncul, dan
  Firebase bisa mengubah redaksi lognya (parsernya kecil dan tercakup fixture).
- Elemen dicari lewat `id`, `text` (persis atau `contains`), atau `accessibility_id`; tanpa XPath. `tap` memakai kecocokan pertama,
  jadi buat target sespesifik mungkin.
- Lock device berupa file lokal: tidak mengoordinasikan dua mesin yang berbagi satu device.
- Workflow yang gagal di antara `open` dan `close` menyerahkan sesinya ke batas idle (default 5 menit) dan batas waktu; lock lalu
  dibebaskan (atau langsung kalau proses plugin sudah tidak ada).
