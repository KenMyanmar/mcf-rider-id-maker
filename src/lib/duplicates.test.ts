import { describe, expect, it } from "vitest";
import { appendOverrideNote, classifyDuplicate, isHardBlock, isValidUci, normaliseName } from "./duplicates";

describe("isValidUci", () => {
  it("accepts exactly 11 digits, leading zeros kept", () => {
    expect(isValidUci("10012345678")).toBe(true);
    expect(isValidUci("00012345678")).toBe(true);
  });
  it("rejects 10 or 12 digits, letters and spaces", () => {
    expect(isValidUci("1001234567")).toBe(false);
    expect(isValidUci("100123456789")).toBe(false);
    expect(isValidUci("1001234567a")).toBe(false);
    expect(isValidUci("100 1234 567")).toBe(false);
  });
});

describe("normaliseName", () => {
  it("ignores case, extra spaces and punctuation", () => {
    expect(normaliseName("  Aung   Ko-Ko. ")).toBe(normaliseName("aung ko ko"));
  });
});

describe("classifyDuplicate", () => {
  const row = { uci_id: "00012345678", nrc: "12/ABC(N)123456", full_name: "Aung Ko Ko", dob: "2001-03-04", phone: "09 123 456 789" };
  it("UCI beats everything and is the only hard block", () => {
    expect(classifyDuplicate({ ...row }, row)).toBe("uci");
    expect(isHardBlock("uci")).toBe(true);
    expect(isHardBlock("nrc")).toBe(false);
    expect(isHardBlock("name_dob")).toBe(false);
    expect(isHardBlock("phone")).toBe(false);
  });
  it("NRC beats name + DOB and phone", () => {
    expect(classifyDuplicate({ ...row, uci_id: null }, row)).toBe("nrc");
  });
  it("name + DOB beats phone, ignoring case and spacing", () => {
    expect(classifyDuplicate({ full_name: "AUNG  ko ko", dob: "2001-03-04", phone: "+959123456789" }, row)).toBe("name_dob");
  });
  it("same name with a different DOB is not a name match", () => {
    expect(classifyDuplicate({ full_name: "Aung Ko Ko", dob: "2001-03-05" }, row)).toBeNull();
  });
  it("phone alone is the weakest match", () => {
    expect(classifyDuplicate({ full_name: "Su Su", dob: "2010-01-01", phone: "+959123456789" }, row)).toBe("phone");
  });
  it("an empty UCI ID never matches an empty UCI ID", () => {
    expect(classifyDuplicate({ uci_id: "" }, { uci_id: "" })).toBeNull();
    expect(classifyDuplicate({ uci_id: null }, { uci_id: null })).toBeNull();
  });
  it("a different UCI ID does not match", () => {
    expect(classifyDuplicate({ uci_id: "00012345679" }, { uci_id: "00012345678" })).toBeNull();
  });
});

describe("appendOverrideNote", () => {
  it("keeps the existing note and adds the override line", () => {
    expect(appendOverrideNote("abc", "twin brother")).toBe("abc\nDuplicate override: twin brother");
  });
  it("an empty note gives just the override line", () => {
    expect(appendOverrideNote(null, " twin brother ")).toBe("Duplicate override: twin brother");
    expect(appendOverrideNote("  ", "x")).toBe("Duplicate override: x");
  });
});
