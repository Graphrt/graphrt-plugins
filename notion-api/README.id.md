# notion-api (Bahasa Indonesia)

Ringkasan penambahan di versi `1.1.0-beta.1`. Dokumentasi lengkap (bahasa Inggris) ada di [README.md](README.md).

## Upload file (screenshot) ke Notion
Dua operasi baru memakai file upload API resmi Notion:

| Operasi | Fungsi |
|---------|--------|
| `upload_file` | Membuat upload dan mengirim byte file (path lokal di dalam `NOTION_API_UPLOAD_DIR`, atau URL https). Hasilnya `data.file_upload_id`. |
| `attach_file` | Menempelkan upload ke page: sebagai blok (`file`, `image`, `pdf`, `audio`, `video`) atau sebagai item di property **Files** (`property_name`). |

```yaml
- { id: shot, type: notion-api.upload_file, file: "/work/shots/login-web.png" }
- id: attach
  type: notion-api.attach_file
  file_upload_id: "{{#shot.data.file_upload_id#}}"
  page_id: "{{#row.id#}}"
  property_name: Screenshot
```

- Batas 20 MiB per file (workspace gratis: 5 MiB). Upload yang tidak ditempelkan kedaluwarsa setelah satu jam.
- File lokal hanya dibaca dari folder `NOTION_API_UPLOAD_DIR` (dalam sandbox graphrt, beri izin lewat
  `GRAPHRT_PLUGIN_NOTION_API__UPLOAD_DIR`). Tanpa variabel ini hanya URL https yang diterima.
- `attach_file` ke property Files menambah file dan mempertahankan file lama; `replace: true` menimpa.
- Tidak di-retry setelah hasil tidak jelas (error menyebut cara mengecek). Baru diuji dengan fixture, belum dengan workspace Notion sungguhan.

## Tracking QA di database Notion
- Baca database dengan kolom `Component`, `Trigger`, `Event`, `Params`, `Notes` memakai `query_database`
  (filter `Testing Result` kosong untuk baris yang belum diuji).
- Tulis hasil dengan `update_page_properties`: `values: {"Testing Result": "Pass", "Test Note": "..."}`
  (select, status, dan rich text didukung).
