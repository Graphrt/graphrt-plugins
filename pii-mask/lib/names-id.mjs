/**
 * Word lists for the local person and address detectors. All lower case. The lists are small on purpose: a long list
 * of names is mostly common words ("sari", "indah", "bunga"), and every entry is a chance to mask a word that is not
 * a person. Names missing here are still found after a cue ("Bapak", "a.n.", "Nama:"), and any name can be added with
 * `terms`.
 */

// Given names (and name parts such as "dwi" or "nur") common in Indonesia. Words that are also everyday words are left out.
export const GIVEN_NAMES = new Set(`
abdul abdullah adam adi adit aditya adrian agung agus ahmad aisyah akbar alamsyah ali alif alvin amir andi andika andre
andreas andrew andri andry angga anggi anggun anita anton antonius arief arif ariyanti arman arya aryo asep ayu azis
bagas bagus bambang bayu benny bernadus bima bintang budi budiman
cahyo catur chandra charles chris christian christina citra clara cornelius
dedi dedy denny dewa dewi dian dicky dimas dina dinda dita dodi doni dwi dyah
edi edward edy eka eko elisabeth elizabeth emilia endang erik erlangga erwin eva evi evelyn
fachri fadli fahmi faisal fajar farhan farida fatimah fauzi felix ferdi ferry fikri firman fitri fitria frans freddy fransiska
galih gilang gunawan gunadi gita grace gregorius gunawan
hadi hafiz hakim halim hamdan hana handoko hanif hari harry hartono hasan hendra hendri hendrik henry heri herman hermawan hidayat
imam indra intan irawan irfan irma isma iwan
jeffry joko jonathan joni joko joseph josephine julia julius juned
kartika kevin kristina krisna kurniawan
laila lestari lia lilis lina linda lukman luki lusi
made mahendra mahmud mamat mario markus maria martin maya melinda mega michael mochamad mohamad mohammad muhamad muhammad mukhlis mulyadi mulyono mustofa
nanda nanang natalia nia nina nining novi novita nugroho nur nurdin nurul
okta olivia oktavia
panji pratama pratiwi prasetyo priyanto putra putri
rachmat rahmat rahayu rahman raden rafi rahmawati rangga ratna rendi rendy reza ricky ridwan rina rini risa rival rizal rizky rizki robert roni rudi rudy rully
saiful salsabila samuel santi saputra setiawan setiadi shinta siska siti slamet sri subekti sudirman suci sugeng suharto suherman sulistyo sultan sumarni supriyadi surya susanti susilo susi sutrisno syahrul syifa
taufik teguh tia tika tomi toni tri tuti
umar utami utomo
vera vicky vina vincent vivi
wahyu wati wawan wayan wibowo widya wijaya wulan wulandari
yanti yoga yogi yohanes yosef yudi yulia yuli yunita yusuf yuni
zahra zainal zaki zulkifli
`.split(/\s+/).filter(Boolean));

// Words that look like a name part (a capital letter) but end one: sentence openers, roles, places, everyday words
// that follow a title ("Ibu Kota", "Bapak Presiden"). A name run stops before the first one.
export const NAME_STOP_WORDS = new Set(`
a about after all and anda apa atau akan agar ada api apartemen atas
bahwa bank banyak baru bapak belum besar bila bisa bpk bu buat
cabang cc cek customer
dan dari dalam dear dengan di dia dokter dr dari dept direktur divisi
email error
foto
gedung gang guru
halo hai hari hormat hotel
ibu ini itu info invoice
jakarta jalan jam jl jln jumat
kab kabupaten kami kamu kantor kapan karena kasih kecamatan kecil kel kelurahan kepada kepala kita kode kota kuasa
laporan lagi lalu lantai lorong
maaf mari menteri minta mohon masih mas mbak
nama nik no nomor npwp
oleh orang
pada pak pelanggan perusahaan pesan pt pak presiden produk provinsi pukul
rabu rekening rt rw rumah
sabtu saya saudara saudari sdr sdri selamat selasa selatan senin sebagai sebelum sejak sekali sekarang sesuai setelah silakan sudah sudara sumber
tanggal telah telepon telp tentang terima terimakasih tidak tim tolong tuan tertanda
untuk utara timur barat tengah
wa
yang yth
`.split(/\s+/).filter(Boolean));

// Lower-case words that can sit inside a name ("Ahmad bin Hasan", "Siti binti Ali").
export const NAME_PARTICLES = new Set(["bin", "binti", "van", "de", "der", "al", "el"]);

// Words after which a name follows. `title` ones are matched with a capital letter only ("Bu" and "pak" are also
// everyday words); the labels are matched in any case.
export const TITLE_WORDS = ["Bapak", "Bpk", "Ibu", "Pak", "Bu", "Sdr", "Sdri", "Saudara", "Saudari", "Tuan", "Nyonya", "Nona", "Tn", "Ny", "Nn", "Mas", "Mbak", "Kak", "Mr", "Mrs", "Ms", "Miss", "Dr", "Drs", "Dra", "Ir", "Prof", "Hj", "Yth", "Dear"];

// Abbreviations that end with a dot inside an address ("Jl. Jend. Sudirman"), so the dot does not end the street name.
export const ADDRESS_ABBREVIATIONS = new Set(["jend", "letjen", "mayjen", "brigjen", "kol", "lt", "kapt", "kh", "hj", "h", "dr", "drs", "ir", "prof", "hos", "st", "ps", "pgs", "gg", "jl", "jln", "no", "kel", "kec", "kab", "prov", "dsn", "blok", "kav"]);
