# Stock Opname Database — Web App Update DB ITEM SO

Project Google Apps Script yang berdiri sendiri (terpisah dari aplikasi MR Dairy di root repo).
Hanya dua file yang perlu dipasang: `Code.gs` dan `Index.html`.

## 1. Setup

1. **Buat project.** Buka spreadsheet DATABASE → *Ekstensi → Apps Script*. Bila spreadsheet itu sudah punya script lain, buat project baru di <https://script.google.com> agar `doGet()` tidak bentrok.
2. **Pasang kode.** Ganti isi `Code.gs`, lalu tambah file HTML bernama persis `Index` dan tempel isi `Index.html`.
3. **Zona waktu.** *Setelan Project* → zona waktu `(GMT+07:00) Jakarta`.
4. **Script Properties.** *Setelan Project → Properti Skrip*, tambahkan:

   | Properti | Isi |
   |---|---|
   | `SPREADSHEET_ID` | ID (atau URL lengkap) spreadsheet DATABASE |
   | `SETUP_ADMIN_USERNAME` | 3–32 karakter: huruf, angka, `.` `_` `-` |
   | `SETUP_ADMIN_PASSWORD` | min. 8 karakter, ada huruf dan angka |
   | `SETUP_ADMIN_NAME` | opsional, nama tampilan |

5. **Buat akun admin.** Di editor pilih `initializeAdminAccount` → *Jalankan* → izinkan akses. Password disimpan sebagai hash, dan semua properti `SETUP_*` dihapus otomatis.
6. **Cek konfigurasi.** Jalankan `checkSetup`; semua baris di log eksekusi harus ✅.
7. **Deploy.** *Deploy → Deployment baru → Aplikasi web*. Jalankan sebagai: **Saya**. Akses: **Siapa saja yang memiliki Akun Google** (atau hanya domain Anda bila memakai Workspace).

Tidak ada layanan lanjutan (Advanced Services) yang perlu diaktifkan. Setelah mengubah kode: *Kelola deployment → Edit → Versi baru*.

### Administrasi akun

| Kebutuhan | Isi properti | Jalankan |
|---|---|---|
| Tambah user / ganti password | `SETUP_ADMIN_USERNAME`, `SETUP_ADMIN_PASSWORD` | `initializeAdminAccount` |
| Hapus user | `SETUP_DELETE_USERNAME`, `SETUP_CONFIRM` = `YES` | `deleteUserAccount` |
| Paksa logout semua sesi | `SETUP_CONFIRM` = `YES` | `revokeAllSessions` |

### Keamanan

- Sesi berakhir setelah 4 jam tidak aktif; login dikunci 15 menit setelah 5 kali gagal.
- Editor project Apps Script dapat membaca Script Properties dan mengubah kode. Batasi siapa yang menjadi editor.
- Pengguna web app tidak perlu diberi akses ke spreadsheet.

## 2. Aturan pemrosesan

- **Duplikat.** Template memuat satu baris per UOM, jadi nama yang sama muncul berkali-kali. Database menyimpan satu baris per item (kemunculan pertama).
- **Normalisasi.** Trim, lalu hapus spasi tepat setelah kode `[...]` di awal nama. Tanda `]` lain di tengah nama tidak disentuh.
- **Pencocokan RCV.** Nama lengkap setelah normalisasi; beda huruf besar/kecil dan spasi ganda diabaikan. Kode sama tetapi nama berbeda = NOT MATCHED.
- **Upload Excel menulis ulang kolom B dari RCV, kecuali hasil edit manual.** Item NOT MATCHED tanpa edit manual dikosongkan. Preview menampilkan jumlah edit yang dipertahankan dan isi lama yang akan berubah.
- **Yang dihitung sebagai edit manual** hanya isi yang disimpan lewat tombol *Edit* di aplikasi. Isi yang diketik langsung di Google Sheets tidak dikenali; untuk melindunginya, klik *Edit* lalu *Simpan* tanpa mengubah isinya.
- **Mengembalikan item agar mengikuti RCV:** *Edit → Pakai nilai RCV → Simpan*, atau simpan dalam keadaan kosong.
- **Baris 1–2 dan kolom C dst. tidak disentuh.** Bila kolom C dst. berisi data manual per item, posisinya tidak ikut bergeser dengan kolom A.
- **Sheet yang dibuat otomatis:** `LOG UPDATE`, `EDIT MANUAL UOM` (tersembunyi, daftar hasil edit manual; jangan dihapus), dan `BACKUP DB ITEM SO` (tersembunyi, hanya menyimpan satu snapshot terakhir). Backup dapat dimatikan lewat `CONFIG.ENABLE_PERSISTENT_BACKUP`.

### Fitur dashboard (tanpa upload Excel)

- **Filter kategori** dari awalan kode: `IF` Food, `IB` Beverage, `IO` Other, `IM` Merchandise. Kode lain masuk tab *Tanpa Kategori*, yang hanya muncul bila ada isinya.
- **Sinkronkan dengan RCV** memperbarui kolom B saja. Pilihannya: *Perbarui semua* (edit manual dipertahankan), *Perbarui semua, timpa edit manual* (muncul bila ada edit manual), atau *Isi yang kosong saja*. Item tanpa konversi di RCV tidak diubah. Snapshot dibuat sebelum penulisan.
- **Edit** mengubah UOM > Alt UOM satu item. Ditolak bila baris sudah diubah orang lain sejak halaman dimuat. Nilai lama dan baru dicatat di `LOG UPDATE`; tidak membuat snapshot.
- Kartu **Matched / Not Matched** dihitung langsung dari isi DB ITEM SO terhadap RCV saat ini.

## 3. Testing checklist

Uji pada **salinan** spreadsheet terlebih dahulu (arahkan `SPREADSHEET_ID` ke salinan).

- [ ] `checkSetup` seluruhnya ✅
- [ ] Login salah ditolak; login benar masuk; logout kembali ke login
- [ ] Upload `.xls`/`.csv`, file kosong, dan file dengan header salah → modal error, database tidak berubah
- [ ] Upload template asli → jumlah Nama Item sesuai file
- [ ] Preview: filter Matched / Not Matched / Duplikat, pencarian, dan pagination
- [ ] Proses Update → ringkasan tampil, kolom A & B terisi mulai baris 3
- [ ] Bandingkan 5 item MATCHED dengan RCV secara manual, termasuk item dengan beberapa konversi
- [ ] Item NOT MATCHED: kolom A terisi, kolom B kosong
- [ ] Kolom C dst., format, dan sheet lain tidak berubah
- [ ] `LOG UPDATE` bertambah satu baris (juga untuk sinkronisasi dan edit manual)
- [ ] Download Laporan Excel berhasil dibuka
- [ ] Riwayat Update → Pulihkan Snapshot mengembalikan data lama
- [ ] Ubah sementara nama sheet RCV → proses ditolak tanpa perubahan data
- [ ] Dashboard: jumlah tiap kategori benar dan tombol filter menampilkan awalan kode yang sesuai
- [ ] Ubah satu nilai di RCV → Sinkronkan dengan RCV → hanya item itu yang ada di daftar perubahan, lalu kolom B ikut berubah
- [ ] Edit UOM > Alt UOM satu item → tersimpan di sheet dan tercatat EDIT MANUAL di riwayat
- [ ] Edit satu item, lalu upload Excel → isi hasil edit tetap ada, item lain mengikuti RCV
- [ ] Buka dari HP: menu drawer, tabel dapat digeser, tombol modal terjangkau

## 4. Contoh hasil

RCV (nilai ilustrasi):

| Nama Item | UOM | CONVERT | Uom_convert |
|---|---|---:|---|
| [IB10400030]Sugar Brown Sachet | pcs | 1 | pcs |
| [IB10400030]Sugar Brown Sachet | pcs-1 | 1 | [HS] BROWN SUGAR |
| [IB10400159]Sweetener | pack | 100 | pcs |

| Excel kolom A | DB ITEM SO kolom A | DB ITEM SO kolom B | Status |
|---|---|---|---|
| `[IB10400030] Sugar Brown Sachet` (baris 3) | `[IB10400030]Sugar Brown Sachet` | `1 pcs \| 1 [HS] BROWN SUGAR` | MATCHED |
| `[IB10400030] Sugar Brown Sachet` (baris 4, 5) | – | – | DUPLIKAT, tidak ditulis ulang |
| `[IB10400159] Sweetener` | `[IB10400159]Sweetener` | `100 pcs` | MATCHED |
| `[IB20100001] Absolute Vodka` | `[IB20100001]Absolute Vodka` | *(kosong)* | NOT MATCHED |
