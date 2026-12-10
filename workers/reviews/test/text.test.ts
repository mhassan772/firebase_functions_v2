import { describe, expect, it } from "vitest";
import { LEVEL_THRESHOLD_MINUTES, levelFor } from "../src/level";
import { cleanText, cleanWords, hasContact, hasLink, hitsReservedName, hitsWordList, storedWord } from "../src/text";

describe("cleanText", () => {
  it("removes tashkeel and tatweel", () => {
    expect(cleanText("كِتَابٌ")).toBe("كتاب");
    expect(cleanText("جـــميل")).toBe("جميل");
  });

  it("unifies alef, ya and ta marbuta forms", () => {
    expect(cleanText("أ إ آ ٱ")).toBe("ا ا ا ا");
    expect(cleanText("على")).toBe("علي");
    expect(cleanText("مكتبة")).toBe("مكتبه");
  });

  it("collapses a letter repeated three or more times but keeps doubles and digits", () => {
    expect(cleanText("رااااائع")).toBe("راائع");
    expect(cleanText("goood")).toBe("good");
    expect(cleanText("Mantoooooq")).toBe(cleanText("Mantooq"));
    expect(cleanText("good")).toBe("good");
    expect(cleanText("01000000000")).toBe("01000000000");
  });

  it("converts Arabic-Indic and extended digits", () => {
    expect(cleanText("٠١٢٣٤٥٦٧٨٩")).toBe("0123456789");
    expect(cleanText("۰۱۲۳۴۵۶۷۸۹")).toBe("0123456789");
  });

  it("removes zero-width characters and lower-cases Latin", () => {
    expect(cleanText("ك​ل‌ب﻿")).toBe("كلب");
    expect(cleanText("WWW")).toBe("ww");
  });
});

// Refusals are hard blocks: each table holds the evasions to catch and the ordinary review text
// that must pass (the cases from the independent review of 2026-12-10).
describe("hasLink", () => {
  it.each([
    "زوروا https://example.org/x",
    "www.example",
    "wwW.x",
    "رابط example.com هنا",
    "EXAMPLE.NET",
    "موقع ex\u200bample.com",
    "t.me/abc",
    "t . me/abc",
    "wa.me/201234",
    "example dot com",
    "me at gmail dot com",
    "example نقطه com",
    "example(.)com",
    "example[.]com",
    "x [dot] com",
    "x (dot) com",
    "example\u3002com",
    "example\uFF0Ecom",
    "example\uFF61com",
    "example . com",
    "w w w . x . c o m",
    "موقع.كوم",
    "موقع.نت",
    "example.co.uk",
    "bit.ly/x",
    "goo.gl/x",
    "youtu.be/x",
    "youtu.be",
    "youtube.com/@x",
    "tiktok.com",
    "x.page",
    "hxxp://x",
    "mysite.eg",
  ])("refuses %s", (text) => {
    expect(hasLink(text)).toBe(true);
  });

  it.each([
    "كتاب رائع جدا",
    "الجزء 3.5 أفضل",
    "مثلا: أ.د. محمد",
    "كتاب رائع... انصح به",
    "رائع ... انصح",
    "انتهيت.ثم بدأت",
    "انتهيت. ثم بدأت",
    "Great book.Recommended",
    "the end.It was good",
    "great book.My favourite",
    "Dr.Sa'ad",
    "mr.in",
    "ab.eg",
    "vol.ii",
    "e.g. this",
    "i.e. that",
    "p.s. I loved it",
    "سنة 1445 هـ",
    "ص 123",
    "me@example.com",
    "@user123",
  ])("accepts %s", (text) => {
    expect(hasLink(text)).toBe(false);
  });
});

describe("hasContact", () => {
  it.each([
    "راسلني a.b@mail.co",
    "me@example.com",
    "اتصل 01012345678",
    "اتصل 010 1234 5678",
    "اتصل 010-1234-5678",
    "اتصل (010) 123.45.678",
    "اتصل ٠١٠١٢٣٤٥٦٧٨",
    "اتصل ٠١٠ ١٢٣ ٤٥٦٧٨",
    "0\u200b1\u200b0\u200b1\u200b2\u200b3\u200b4\u200b5",
    "0100 123 4567",
    "01oo1234567",
    "01OO1234567",
    "+20 10 0123 4567",
    "010 0123 45 67",
    "0 1 0 0 1 2 3 4 5 6 7",
    "010/0123/4567",
    "010,0123,4567",
    "010 , 0123 , 4567",
    "010\u060C0123\u060C4567",
    "\u{1D7CE}\u{1D7CF}\u{1D7CE}\u{1D7CE}\u{1D7CF}\u{1D7D0}\u{1D7D1}\u{1D7D2}\u{1D7D3}\u{1D7D4}\u{1D7D5}",
    "page 12345678",
    "chapters 1.2.3.4.5.6.7.8",
    "1445 1446 1447",
  ])("refuses %s", (text) => {
    expect(hasContact(text)).toBe(true);
  });

  it.each([
    "سمعته 3 مرات",
    "عام 1445 هجري",
    "1234567",
    "1445-1446",
    "رقم 1445 1446",
    "listened 2024 2025",
    "from 1440 to 1445",
    "الحلقة 12 من 2023 و 2024",
    "ج 1 ص 234 ط 2005",
    "ISBN 978-3-16-148410-0",
    "isbn: 0-306-40615-2",
    "ردمك 9789953123456",
    "ص 123",
    "كتاب رائع... انصح به",
    "me@gmail",
  ])("accepts %s", (text) => {
    expect(hasContact(text)).toBe(false);
  });
});

describe("word list", () => {
  const entries = [
    { word: storedWord("كلمة سيئة")!, kind: "word" as const },
    { word: storedWord("سب")!, kind: "word" as const },
    { word: storedWord("منطوق")!, kind: "reserved_name" as const },
    { word: storedWord("Support Team")!, kind: "reserved_name" as const },
  ];

  it("stores entries cleaned", () => {
    expect(storedWord("  كَلِمَةٌ   سَيِّئَةٌ ")).toBe("كلمه سيئه");
    expect(storedWord("   ")).toBeNull();
    expect(storedWord("ab".repeat(31))).toBeNull();
  });

  it("matches whole words and phrases after cleaning", () => {
    expect(hitsWordList("هذه كَلِمَـةٌ سيئة!", entries)).toBe(true);
    expect(hitsWordList("لا سب هنا", entries)).toBe(true);
    expect(hitsWordList("سبب وجيه", entries)).toBe(false);
  });

  it("ignores reserved names in comment checks", () => {
    expect(hitsWordList("منطوق رائع", entries)).toBe(false);
  });

  it("matches a reserved name contained in a name, spaces removed", () => {
    expect(hitsReservedName("فريق مَنْطُوق", entries)).toBe(true);
    expect(hitsReservedName("TheSupportTeam1", entries)).toBe(true);
    expect(hitsReservedName("أبو عمر", entries)).toBe(false);
  });

  const reserved = ["منطوق", "مشرف", "admin", "mantooq"].map((word) => ({ word: storedWord(word)!, kind: "reserved_name" as const }));

  it.each([
    "منـــطوق",
    "مَنْطُوق",
    "م ن ط و ق",
    "منطووق",
    "مـ.ـنطوق",
    "\uFEE3\uFEE8\uFEC4\uFEEE\uFED5",
    "مںطوق",
    "منطۆق",
    "adm\u0456n",
    "\u0430dmin",
    "ADMIN",
    "a.d.m.i.n",
    "مشرڤ",
    "مشرف_1",
    "مُشْرِف",
    "Mantooq",
    "Mantoooooq",
    "mant00q",
  ])("holds the reserved-name evasion %s", (name) => {
    expect(hitsReservedName(name, reserved)).toBe(true);
  });

  it.each(["أبو عمر", "Ahmed 2024", "محمد"])("lets %s through", (name) => {
    expect(hitsReservedName(name, reserved)).toBe(false);
  });

  it("cleans words to letters and digits", () => {
    expect(cleanWords("أهلاً، بِك!")).toBe("اهلا بك");
  });
});

describe("levelFor", () => {
  it("pins the app's eight thresholds", () => {
    expect(LEVEL_THRESHOLD_MINUTES).toEqual([0, 480, 960, 2400, 6000, 18000, 42000, 90000]);
  });

  it("maps total seconds to levels", () => {
    expect(levelFor(0)).toBe(0);
    expect(levelFor(480 * 60 - 1)).toBe(0);
    expect(levelFor(480 * 60)).toBe(1);
    expect(levelFor(36_000)).toBe(1);
    expect(levelFor(6000 * 60)).toBe(4);
    expect(levelFor(90000 * 60)).toBe(7);
    expect(levelFor(1e12)).toBe(7);
    expect(levelFor(Number.NaN)).toBe(0);
  });
});
