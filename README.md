# CC-CEDICT Explorer

A local, browser-only Chinese–English dictionary browser for your own copy of
CC-CEDICT, laid out like a compact print dictionary:

**syllable → tone → character → word family**

No server, account or build step. Your file is read and indexed in a Web Worker
inside the page and never leaves your computer.

## Online

**<https://tmfelwu.github.io/cedict-explorer/>** loads the included copy of CC-CEDICT
(`data/`, release of 2026-05-04) automatically. You can still load your own file from
**Data → Load your own file…**; a file you choose is remembered in your browser and is
used instead of the included copy until you pick **Use included CC-CEDICT** again.

## 1. Get CC-CEDICT (for offline use or a newer release)

1. Go to <https://www.mdbg.net/chinese/dictionary?page=cc-cedict>.
2. Download either `cedict_1_0_ts_utf-8_mdbg.zip` or `cedict_1_0_ts_utf-8_mdbg.txt.gz`.
   You can load either one as it is; unzipping is optional.

You can also load:

- the unpacked `cedict_ts.u8` / `.txt` file;
- a **CSV or TSV** file with a header row naming the columns. The names are not case-sensitive:

  | needed | accepted header names |
  |---|---|
  | traditional | `Traditional`, `Trad` |
  | simplified | `Simplified`, `Simp` |
  | pinyin | `PinyinNumbered` (preferred, e.g. `cha2 ye4`) or `Pinyin`; tone-marked pinyin works if the syllables are space-separated (`chá yè`) |
  | definitions | `English`, `Definitions`, `Meaning`; separate senses with `/`, as CC-CEDICT does |
  | optional frequency | `Frequency`/`Freq`/`Count` (higher = more common) or `Rank` (lower = more common) |

## 2. Run it

Open `index.html` in a current browser (Chrome, Edge, Firefox or Safari) by
double-clicking it. That's all.

If your browser blocks pages opened from the file system, serve the folder instead:

```sh
cd hanziWriter-dict
python3 -m http.server 8000     # then open http://localhost:8000
```

Served over http(s) (as above, or on GitHub Pages), the page loads the copy in `data/`
by itself. Opened as a file, it asks for one: drop the file onto the page, or click **Choose file…**. To try it first,
click **Try the built-in sample**: 126 real entries for 茶, 查, 察, 行, 长, 干 and others.
`sample/` contains the same excerpt as `.txt` and `.csv`.

A progress bar shows the reading, parsing and indexing stages. The full file of
about 125,000 entries takes 1–2 seconds and the page stays responsive.
With **Remember the file in this browser** ticked (the default), the file is kept
in the browser's IndexedDB storage and reopens the next time you open the page.
To remove it, open **Data → Forget saved file**.

## 3. Using it

- **Syllable index**: every syllable that occurs as the reading of a single-character
  entry, grouped by initial letter. The small number is how many characters have that reading.
- **Syllable page**: separate tone groups (dā, dá, dǎ, dà, neutral), each listing the characters
  with that reading and a short gloss. A character with several readings appears under each one
  (查 is under both chá and zhā). Use ‹ › to move to the neighbouring syllables.
- **Character page**: the simplified and traditional forms side by side, each labelled (the
  breadcrumb also tags the character 简 Simplified, 繁 Traditional, or 简 = 繁 when they are the same);
  every reading with its CC-CEDICT definitions; a **character breakdown**; then collapsible lists of
  *words beginning with* the character and *words containing it elsewhere*. Each word shows the
  traditional and simplified forms, full pinyin and the definitions. If the character has more
  than one reading, chips such as **háng 22 · xíng 142** filter the words by how the character is
  read *in that word*.
- **Character breakdown**: how the character is built (left–right, top–bottom, …), each part with
  its pinyin and gloss from CC-CEDICT, which part gives the *meaning* and which the *sound*, the radical,
  and other characters sharing the same sound part (扰 → 尤 yóu → 犹 鱿 疣 …). Parts can be opened
  further (扌 → 二 + 亅). When simplified and traditional forms differ (扰 / 擾), both are shown side by side.
  Covers about 9,500 common characters; the data loads the first time you open a character.
- **Key words** (right-hand column; above the definitions on narrow screens): the HSK words that contain
  the character, grouped by level and most common first, with pinyin and a short gloss. Every character
  in a word links to its own page. Switch between **HSK 2026** (the current HSK 3.0 syllabus, levels 1–6
  and 7–9; the default), **HSK 2021** (the first HSK 3.0 word list) and **HSK 2.0** (the classic levels 1–6);
  the choice is remembered. The three disagree a lot: 思念 is 7–9 in 2021 but 6 in 2026 and HSK 2.0. The page header says at which level the character first
  appears, the full word lists tag HSK words, and offer **HSK words only** and **Common first**
  (HSK words by frequency rank, then the rest by pinyin). In the syllable grid, a small number marks
  the lowest HSK level of a word that uses the character *with that reading* (茶 1, 查 2, 察 3 under chá).
- **Traditional / Simplified** toggle in the header. On a character page it opens the matching form (着 → 著); if a simplified
  character has several traditional forms, it opens the one used in the most HSK words (里 → 裡) and the others are linked.
- **Search** (press `/`): a character (`茶`), a word (`茶叶`), or pinyin as
  `cha2`, `chá`, `lv4` / `lü4` / `lu:4` / `lǜ`, `zhong1guo2`, `zhōngguó` or toneless `zhongguo`.
- **Keeping your place**: the breadcrumb (Index › cha › chá › 茶) and the browser's Back button
  return you to where you were. The index highlights the last syllable you visited and scrolls to it.

## How the data is interpreted

- **Syllable index**: built only from single-character entries whose pinyin is one valid
  syllable. Entries such as 瓩 [qian1 wa3] and `xx5` (unknown reading) still get character pages
  but are left out of the index.
- **Word-level pinyin**: parsed per entry. When an entry has exactly one pinyin token per
  character, the reading of each character *in that word* is recorded, so 银行 counts under háng and
  行人 under xíng. The 37 entries in the May 2026 release where tokens and characters don't line up
  (e.g. some with Latin letters) are listed under "unaligned" rather than guessed.
- **Definitions**: shown exactly as published. Cross-references like `個|个[ge4]` are made
  clickable without changing the text.
- **Duplicate headwords**: entries that share a headword but differ in reading (or in their
  other-script form, e.g. simplified 干 for 乾/幹/干) are listed together under one headword, each with
  its own pinyin and definitions.
- **HSK levels**: matched to CC-CEDICT entries by headword and exact pinyin (11,414 of 11,470 words; 15
  more by toneless pinyin; 41 phrases absent from CC-CEDICT, such as 打篮球, appear in Key words using the
  HSK list's own pinyin and meaning). For single characters the HSK list names every reading, so
  surname-only and "variant of" readings are ignored when a proper reading exists (查 is level 2 as chá,
  not as Zhā). Where it lists two proper readings, both get the level (都 dōu and dū).
- **Ordering**: CC-CEDICT has no frequency field, so words are sorted by pinyin, syllable by
  syllable and then by tone. ü sorts as in the Xiandai Hanyu Cidian: lu, lü, luan, lüe, lun, luo.
  Within a tone group, characters are in Unicode order, which for CJK ideographs follows radical and
  stroke count. A **Common first** option appears only if a CSV you load has a frequency or rank column.

## Files

```
index.html          page, layout and styles
js/dict-core.js     parsing, pinyin and indexes (runs in a Web Worker; also loads in Node)
js/app.js           user interface, routing and search
js/sample-data.js   the built-in sample (generated from sample/cedict-sample.txt)
js/decomp-data.js   character breakdowns, from Make Me a Hanzi's dictionary.txt (LGPL-3.0)
js/hsk-data.js      HSK 2.0/3.0 levels and frequency ranks, from complete-hsk-vocabulary (MIT)
licenses/           licence texts for the Make Me a Hanzi and complete-hsk-vocabulary data
sample/             sample CC-CEDICT excerpt as .txt and .csv
data/               included CC-CEDICT release (.txt.gz) used by the hosted page
```

## Attribution and licence

Dictionary data: **CC-CEDICT**, a community-maintained Chinese–English dictionary published by
[MDBG](https://www.mdbg.net/chinese/dictionary?page=cc-cedict), licensed under the
[Creative Commons Attribution-ShareAlike 4.0 International License](https://creativecommons.org/licenses/by-sa/4.0/).
CC-CEDICT builds on CEDICT, © 1997, 1998 Paul Andrew Denisowski.

The included `data/cedict_1_0_ts_utf-8_mdbg.txt.gz` is an unmodified copy, and the sample files in `sample/` and `js/sample-data.js` are excerpts of CC-CEDICT and fall under
the same licence. If you redistribute data derived from CC-CEDICT, credit it and use CC BY-SA 4.0.
Character breakdowns: [Make Me a Hanzi](https://github.com/skishore/makemeahanzi) by Shaunak
Kishore, `dictionary.txt` (decomposition, radical, etymology fields only), licensed under the GNU
Lesser General Public License v3 or later; see `licenses/makemeahanzi-LGPL-3.0.txt`.

HSK levels and frequency ranks: [complete-hsk-vocabulary](https://github.com/drkameleon/complete-hsk-vocabulary)
by Yanis Zafirópulos, MIT licence (`licenses/complete-hsk-vocabulary-MIT.txt`); its frequency ranks derive
from SUBTLEX-CH.

The page shows this attribution in its footer and in the **Data** dialog, along with the
release date and licence read from your file's header.
