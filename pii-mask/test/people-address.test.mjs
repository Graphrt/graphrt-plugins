import { test } from "node:test";
import assert from "node:assert/strict";
import { createDetector } from "../lib/detectors.mjs";
import { parseSettings } from "../lib/config.mjs";

// Invented people and places only. [type, text] pairs are what must be found, exactly; "none" means nothing.
const scan = (text) => createDetector(parseSettings({ detect: ["person", "address"] })).scan(text).map((finding) => [finding.type, text.slice(finding.start, finding.end)]);

const CASES = [
  // person: after a title or label
  ["Yth. Bapak Andi Wijaya, mohon konfirmasi.", [["PERSON", "Andi Wijaya"]]],
  ["Ibu Rina Marlina sudah menghubungi kami", [["PERSON", "Rina Marlina"]]],
  ["Kami sudah bicara dengan Pak Hendra kemarin", [["PERSON", "Hendra"]]],
  ["Dear Mr. Kevin Tanuwijaya,", [["PERSON", "Kevin Tanuwijaya"]]],
  ["Nama: SITI NURHALIZA\nStatus: aktif", [["PERSON", "SITI NURHALIZA"]]],
  ["Nama lengkap: dewi lestari", [["PERSON", "dewi lestari"]]],
  ["Transfer a.n. Joko Susilo Putro ya", [["PERSON", "Joko Susilo Putro"]]],
  ["Rekening atas nama Agus Salim bin Hasan", [["PERSON", "Agus Salim bin Hasan"]]],
  ["Nama saya Rina, tolong dibantu", [["PERSON", "Rina"]]],
  ["My name is Budi Hartono and I need help", [["PERSON", "Budi Hartono"]]],
  ["Penerima: Wayan Sudiarta, Denpasar", [["PERSON", "Wayan Sudiarta"]]],
  // person: two capitalised words with a common given name
  ["Halo, saya Budi Santoso dari Surabaya", [["PERSON", "Budi Santoso"]]],
  ["Terima kasih Siti Aminah atas bantuannya", [["PERSON", "Siti Aminah"]]],
  ["Laporan dibuat oleh Rizky Pratama Putra.", [["PERSON", "Rizky Pratama Putra"]]],
  // address
  ["Kirim ke Jl. Melati No. 5, RT 03/RW 04, Kel. Sukamaju, Kec. Cibeunying, Kota Bandung 40123. Terima kasih.", [["ADDRESS", "Jl. Melati No. 5, RT 03/RW 04, Kel. Sukamaju, Kec. Cibeunying, Kota Bandung 40123"]]],
  ["Alamat: Jl. Jend. Sudirman Kav. 52-53, Jakarta Selatan 12190; telp 021-5551234", [["ADDRESS", "Jl. Jend. Sudirman Kav. 52-53, Jakarta Selatan 12190"]]],
  ["Gg. Kenanga 7 RT.003 RW.004 dekat pasar", [["ADDRESS", "Gg. Kenanga 7 RT.003 RW.004"]]],
  ["alamat: jl mawar 3 blok b2 rt 1 rw 2 desa sukamaju", [["ADDRESS", "jl mawar 3 blok b2 rt 1 rw 2 desa sukamaju"]]],
  ["Alamat: Jl. Kenanga 3. Mohon dikirim hari ini.", [["ADDRESS", "Jl. Kenanga 3"]]],
  ["Toko di Jalan Raya Bogor sebelah bank", [["ADDRESS", "Jalan Raya Bogor"]]],
  ["Kode pos 40123", [["ADDRESS", "Kode pos 40123"]]],
  ["Alamat pengiriman: Perumahan Griya Asri Blok C4 No 12, Bekasi\nCatatan: titip satpam", [["ADDRESS", "Perumahan Griya Asri Blok C4 No 12, Bekasi"]]],
  // both, and neighbours of other personal data
  ["Pesanan a.n. Dewi Lestari ke Gg. Kenanga 7 RT.003 RW.004", [["PERSON", "Dewi Lestari"], ["ADDRESS", "Gg. Kenanga 7 RT.003 RW.004"]]],
  ["Jl. Budi Utomo No. 9", [["ADDRESS", "Jl. Budi Utomo No. 9"]]],
  // nothing to find: everyday words that look like markers
  ["Ibu Kota Jakarta ramai, Bapak Presiden hadir", []],
  ["ibu saya dan bapak saya pergi, pak guru datang", []],
  ["Jalan ke pasar ramai, jalan tol macet", []],
  ["Saya jalan kaki ke kantor", []],
  ["Kota Bandung cerah. No. 5 saja. Total 40123 rupiah.", []],
  ["Nama Produk: Kopi Susu, harga 12000", []],
  ["Terima kasih Kasih Mohon Tolong", []],
  ["Kami buka hari Senin sampai Jumat di Jakarta Selatan", []],
  ["Saldo Anda Rp 1.250.000 per 8 Desember 2026", []],
  ["Order TKT-123456 sudah dikirim, nomor resi JNE0012345", []],
  ["Tes RT-PCR hasil negatif; RT 3 jam", [["ADDRESS", "RT 3"]]],
];

test("person and address cases (invented data), each found exactly or left alone", () => {
  for (const [text, expected] of CASES) assert.deepEqual(scan(text), expected, text);
});

// The same cases as a score, so a change to the lists or rules shows as a number. The cases are small and written by
// the author of the rules, so this is a regression guard, not an estimate of accuracy on real data.
test("precision and recall over the written cases do not drop", () => {
  let truePositive = 0;
  let found = 0;
  let wanted = 0;
  for (const [text, expected] of CASES) {
    const got = scan(text).map(JSON.stringify);
    const want = expected.map(JSON.stringify);
    found += got.length;
    wanted += want.length;
    truePositive += got.filter((item) => want.includes(item)).length;
  }
  const precision = truePositive / found;
  const recall = truePositive / wanted;
  assert.ok(precision >= 0.95, `precision ${precision.toFixed(3)}`);
  assert.ok(recall >= 0.95, `recall ${recall.toFixed(3)}`);
});

test("known misses and false alarms, written down so they are not a surprise", () => {
  assert.deepEqual(scan("pak budi dan bu siti"), []); // a lower-case title is not a cue
  assert.deepEqual(scan("Hubungi Sutrisno"), []); // a single name with no title, label or given-name pair
  assert.deepEqual(scan("Sari Roti dan Dewi Sri"), [["PERSON", "Dewi Sri"]]); // a brand is not a given-name pair; a goddess is
  assert.deepEqual(scan("Mohon kirim ke Budi Daya Ikan"), [["PERSON", "Budi Daya Ikan"]]); // a given name starts a capitalised phrase
});

test("a large text is scanned fast, also when it is all capital words or markers", () => {
  for (const unit of ["Budi ", "Jl. ", "RT 1 ", "Bapak Jl. Kel. ", "A ", "Alamat: "]) {
    const started = Date.now();
    scan(unit.repeat(40000));
    assert.ok(Date.now() - started < 3000, unit);
  }
});

test("names and addresses next to emails and phone numbers do not swallow them", () => {
  const text = "Alamat: Jl. Melati 5, Bandung, telp 0812-3456-7890, email andi@contoh.test";
  const found = createDetector(parseSettings({})).scan(text).map((finding) => [finding.type, text.slice(finding.start, finding.end)]);
  assert.deepEqual(found, [["ADDRESS", "Jl. Melati 5, Bandung"], ["PHONE", "0812-3456-7890"], ["EMAIL", "andi@contoh.test"]]);
});
