# google-tag-manager (Bahasa Indonesia)

Plugin **read only** untuk Google Tag Manager API v2. Dokumentasi lengkap (bahasa Inggris) ada di [README.md](README.md).

## Fungsi
Menjawab "tag apa yang aktif di situs sekarang?" dan memberi workflow QA konfigurasi tag dan trigger untuk
dibandingkan dengan event yang benar-benar terkirim dari halaman.

| Operasi | Isi |
|---------|-----|
| `list_accounts`, `get_account` | Akun Tag Manager |
| `list_containers`, `get_container` | Container (web, android, ios, server) dan id publik `GTM-XXXX` |
| `list_workspaces`, `get_workspace`, `list_tags`, `get_tag`, `list_triggers`, `get_trigger` | Draf di workspace (belum tentu yang dipublikasikan) |
| `list_version_headers`, `get_version` | Versi container |
| **`get_live_version`** | Versi yang **sedang dipublikasikan**: `data.tag` adalah daftar tag aktif |

- Parameter id container bernama `gtm_container_id` (bukan `container_id`, nama itu dipakai graphrt di node workflow). Pakai
  `containerId` numerik, bukan `GTM-XXXX`.
- Tag dengan `paused: true` ada di versi live tetapi tidak jalan.

## Kredensial
Scope selalu `https://www.googleapis.com/auth/tagmanager.readonly`. Aktifkan **Tag Manager API** di Google Cloud, lalu pakai
`GOOGLE_REFRESH_TOKEN` + `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET`, atau `GOOGLE_SERVICE_ACCOUNT_JSON` (tambahkan email
service account di Tag Manager → Admin → User management dengan izin Read), atau `GOOGLE_ACCESS_TOKEN`.

## Contoh
```yaml
- id: live
  type: google-tag-manager.get_live_version
  account_id: "6001"
  gtm_container_id: "7002"
```

Status `beta`: dites dengan fixture, dan baru dijalankan sungguhan dengan kredensial tidak valid (`auth_error`).
Kuota default per project kecil (lihat halaman kuota Tag Manager API di Cloud console), jadi batasi concurrency jika banyak worker memakainya.
