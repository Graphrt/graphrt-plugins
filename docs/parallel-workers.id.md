# Menjalankan beberapa worker paralel (web, Android, iOS)

Cara menjalankan satu worker per platform sekaligus di workflow graphrt, dan cara membatasi berapa yang jalan bersamaan.
Ditulis untuk use case QA analytics tracking (satu worker untuk web, Android, dan iOS, lalu perbandingan), tapi berlaku
untuk fan-out apa pun. Versi Inggris: [parallel-workers.md](parallel-workers.md).

Diuji dengan graphrt 0.18.0 dan plugin sementara berisi operasi 1 detik (tanpa panggilan model, tanpa jaringan):

| Pengaturan | Hasil untuk 3 item |
|---|---|
| `iteration`, `is_parallel: true`, `parallel_nums: 3` | ketiganya mulai bersamaan, selesai sekitar 1,1 detik |
| `parallel_nums: 1` | satu per satu, sekitar 3,1 detik |
| `parallel_nums: 3` dan `limits.max_concurrency: 1` di plugin | satu per satu, sekitar 3,1 detik |
| Satu item gagal, `error_handle_mode: continue-on-error` | dua lainnya selesai; yang gagal jadi `null` di `output` dan tercatat di `errors` |

## Polanya
Satu `iteration` atas daftar platform, satu cabang per platform di dalamnya (`if-else`), dan `variable-aggregator` supaya
iteration menghasilkan satu hasil per item. Contoh lengkapnya ada di [versi Inggris](parallel-workers.md#the-pattern).
Edge memakai `handle`, bukan `sourceHandle`. Jika langkah per platform banyak, lebih rapi memakai satu node `workflow`
per platform (`qa-web`, `qa-android`, `qa-ios`). `output` berurutan sesuai input, jadi langkah perbandingan bisa
memasangkannya dengan daftar platform.

## Di mana concurrency dibatasi
Beberapa batas bertumpuk; yang terendah menang.

| Batas | Diatur oleh | Default | Fungsi |
|---|---|---|---|
| `parallel_nums` di node `iteration` | penulis workflow, angka literal | 1 item sekali jalan bila bukan `is_parallel` | Berapa item jalan bersamaan |
| `limits.max_concurrency` di manifest plugin | penulis plugin | 8 kecuali plugin menentukan lain (browser-automation: 4); default graphrt 16 | Request yang ditangani satu proses plugin sekaligus; sisanya antre |
| `BROWSER_AUTOMATION_MAX_SESSIONS` | yang menjalankan `browser-automation` | 2 (1 sampai 4) | Sesi browser hidup bersamaan; `open` tambahan gagal `limit_reached` |
| Satu profil login tersimpan | `browser-automation` | 1 | Satu profil dipakai satu sesi saja, jadi dua item web paralel tidak bisa berbagi `profile` |
| `BROWSER_AUTOMATION_MAX_NAVIGATIONS_PER_MINUTE` | yang menjalankan `browser-automation` | 20 per host | Batas kesopanan per host untuk semua sesi |
| Rate limit provider | provider | Notion sekitar 3 request per detik; Tag Manager API kuota default kecil per project (lihat halaman kuota di Cloud console) | `rate_limited`, diulang setelah jeda dari provider |

Untuk membatasi concurrency, turunkan `parallel_nums` (1 = berurutan; pilihan aman untuk satu emulator atau satu sesi login).
Naikkan `BROWSER_AUTOMATION_MAX_SESSIONS` hanya jika memang ada beberapa item web. Plugin yang terikat perangkat (emulator
Android, simulator iOS) hanya bisa melayani satu run per perangkat: beri tiap item perangkatnya sendiri, atau samakan
`parallel_nums` dengan jumlah perangkat.

## Notion dan file pada run paralel
Menulis ke baris Notion yang berbeda bersifat independen, jadi tiga worker boleh memanggil
`notion-api.update_page_properties` untuk barisnya masing-masing. Screenshot: `browser-automation` menulis ke
`BROWSER_AUTOMATION_SCREENSHOT_DIR`; arahkan `NOTION_API_UPLOAD_DIR` ke folder itu untuk `notion-api.upload_file`. Beri
tiap worker nama file sendiri (mis. dengan nama platform).

## Temuan untuk graphrt
- **`parallel_nums` tidak bisa berasal dari input.** `parallel_nums: "{{#start.workers#}}"` ditolak saat workflow dimuat
  (`expected usize`), sehingga orang yang menjalankan workflow tidak bisa memilih 1 atau 3 tanpa mengubah file. Dilaporkan di
  [Graphrt/graphrt#407](https://github.com/Graphrt/graphrt/issues/407). Sementara itu simpan dua salinan workflow
  (`parallel_nums: 1` dan `3`) atau turunkan `limits.max_concurrency` plugin.
- Selain itu tidak ada yang kurang: item paralel, cabang per item, agregasi, `continue-on-error`, `max_failed_ratio`, dan
  concurrency per plugin berperilaku sesuai dokumentasi.
