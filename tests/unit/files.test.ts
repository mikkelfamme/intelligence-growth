import { describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import { PDFDocument } from "pdf-lib";
import { csvFile, importDate, importDecimal, parseUpload, reportMarkdown, reportPdf, reportXlsx, safeCell } from "../../src/server/files";
import type { ReportContent } from "../../src/server/files";

const report:ReportContent={title:"Budgetgennemgang",preparedAt:"2026-11-24T09:00:00Z",dataMode:"demo",scope:{from:"2026-11-01",to:"2026-11-24",market:"DK"},sections:[{title:"Forbrug",columns:["Kanal","DKK"],rows:[["Google",5200],["=1+1",null]]}],definitions:["Beløb i DKK ekskl. moms."],sources:["Mediefakta"],limitations:["Meta mangler én dag."]};

describe("Eksport og import",()=>{
  it("G48 beskytter regnearksceller med potentielle formler og bevarer almindelig tekst",()=>{
    for(const term of ["=1+1","+123","-123","@SUM(1)","   =1","\tabc"]) expect(safeCell(term)).toBe("'"+term);
    expect(safeCell("Almindelig dansk tekst")).toBe("Almindelig dansk tekst");
    expect(csvFile(["overskrift"],[["=10"]])).toContain('"\'=10"');
  });
  it("håndterer danske CSV-datoer og decimaltal, semikolon og BOM",async()=>{
    const table=await parseUpload(new TextEncoder().encode("\uFEFFdato;beløb\r\n24.11.2026;1.234,50"),"budget.csv");
    expect(table.columns).toEqual(["dato","beløb"]);
    expect(importDate(table.rows[0][0])).toBe("2026-11-24");
    expect(importDecimal(table.rows[0][1])).toBe("1234.50");
  });
  it("håndterer Excels datotal, datocelle og tekstcelle med separate regler",async()=>{
    const wb=new ExcelJS.Workbook();
    wb.addWorksheet("data").addRows([["dato","beløb","note"],[46350,12.5,"tekst"],[new Date("2026-11-24T00:00:00Z"),"1.235,10","=tekst"]]);
    const data=await parseUpload(new Uint8Array(await wb.xlsx.writeBuffer()),"budget.xlsx");
    expect(importDate(data.rows[0][0])).toBe("2026-11-24");
    expect(importDate(data.rows[1][0])).toBe("2026-11-24");
    expect(data.rows[1][2]).toBe("=tekst");
    expect(()=>importDate(60)).toThrow();
    expect(()=>importDate("31.02.2026")).toThrow();
  });
  it("G47 kan læse alle rapportformater og bevarer periode, datakilde og definition",async()=>{
    const md=reportMarkdown(report);
    expect(md).toContain("2026-11-01");
    expect(md).toContain("Beløb i DKK ekskl. moms.");
    expect(md).toContain("Meta mangler én dag.");
    const xlsx=await reportXlsx(report);
    const wb=new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(xlsx) as unknown as Parameters<typeof wb.xlsx.load>[0]);
    expect(wb.worksheets[0].getColumn(2).values).toContain("Beløb i DKK ekskl. moms.");
    expect(wb.worksheets[0].getColumn(2).values).toContain("2026-11-01");
    expect(wb.worksheets[1].getCell("A3").value).toBe("'=1+1");
    expect((await PDFDocument.load(await reportPdf(report))).getPageCount()).toBeGreaterThan(0);
  });
});
