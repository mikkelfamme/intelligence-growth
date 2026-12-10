import { createHash } from "node:crypto";
import { Temporal } from "@js-temporal/polyfill";
import { parse } from "csv-parse/sync";
import ExcelJS from "exceljs";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { AppError } from "./contracts";
import type { Fields } from "./contracts";

const MAX_BYTES=8*1024*1024;
const MAX_UNCOMPRESSED=64*1024*1024;
const MAX_ROWS=12_000;
const MAX_COLS=100;
const ExcelJSFactory = ExcelJS.Workbook;

export function digest(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([,v])=>v!==undefined).sort(([a],[b])=>a.localeCompare(b,"en")).map(([key,val])=>`${JSON.stringify(key)}:${canonical(val)}`).join(",")}}`;
  return JSON.stringify(value)??"null";
}
export function safeCell(value: unknown): string {
  let cell=typeof value==="string"?value:value==null?"":typeof value==="object"?canonical(value):String(value);
  if (/^[\s\u0000-\u001f]*[=+@-]/.test(cell) || /^[\t\r\n]/.test(cell)) cell=`'${cell}`;
  return cell;
}
export function csvFile(headers: readonly string[], rows: readonly (readonly unknown[])[]): string {
  const encode=(x:unknown)=>`"${safeCell(x).replace(/"/g,'""')}"`;
  return "\uFEFF"+[headers,...rows].map(row=>row.map(encode).join(";")).join("\r\n")+"\r\n";
}
function validateArchive(buffer:Buffer):void {
  if (buffer.length<22) throw new AppError("validation_error","Excel-filen mangler en gyldig arkivstruktur.");
  let end=-1;
  for (let i=buffer.length-22;i>=Math.max(0,buffer.length-65557);i--) {
    if(buffer.readUInt32LE(i)===0x06054b50 && i+22+buffer.readUInt16LE(i+20)===buffer.length) {end=i;break;}
  }
  if (end<0) throw new AppError("validation_error","Excel-filen mangler arkivets katalog.");
  const entries=buffer.readUInt16LE(end+10);
  const limit=end;
  let cursor=buffer.readUInt32LE(end+16);
  let size=0;
  if (entries>2500 || cursor>=limit || buffer.readUInt16LE(end+4)!==0 || buffer.readUInt16LE(end+6)!==0) throw new AppError("validation_error","Excel-arkivet har for mange dele eller er opdelt.");
  for(let i=0;i<entries;i++) {
    if(cursor+46>limit || buffer.readUInt32LE(cursor)!==0x02014b50) throw new AppError("validation_error","Excel-arkivets katalog er ugyldigt.");
    size+=buffer.readUInt32LE(cursor+24);
    if (size>MAX_UNCOMPRESSED || (buffer.readUInt16LE(cursor+8)&1)!==0) throw new AppError("validation_error","Excel-filen er krypteret eller overskrider den udpakkede størrelsesgrænse.");
    cursor+=46+buffer.readUInt16LE(cursor+28)+buffer.readUInt16LE(cursor+30)+buffer.readUInt16LE(cursor+32);
  }
}
export type ImportValue=string|number|boolean|null|Date;
export type ParsedTable={columns:string[];rows:ImportValue[][];format:"xlsx"|"csv";excel1904:boolean};
function cellValue(value:ExcelJS.CellValue):ImportValue {
  if (value instanceof Date || typeof value==="number" || typeof value==="boolean" || typeof value==="string") return value;
  if (value && "text" in value && typeof value.text==="string") return value.text;
  if (value && "richText" in value) return value.richText.map(x=>x.text).join("");
  if (value && ("formula" in value || "sharedFormula" in value)) return "«Excel-formel: erstat med en fast værdi»";
  return null;
}
function detectsSeparator(text:string):string {
  let quoted=false;
  let commas=0;
  let semicolons=0;
  let tabs=0;
  for(const ch of text) {
    if(ch==='"') quoted=!quoted;
    if (quoted) continue;
    if (ch==="\n") break;
    if (ch===";") semicolons++;
    if (ch===",") commas++;
    if (ch==="\t") tabs++;
  }
  if (tabs>commas && tabs>semicolons) return "\t";
  return semicolons>=commas?";":",";
}
export async function parseUpload(file:Uint8Array, filename:string):Promise<ParsedTable> {
  if (!file.length || file.length>MAX_BYTES) throw new AppError("validation_error","Filen skal være mellem 1 byte og 8 MB.",413);
  let rows:ImportValue[][];
  let format:ParsedTable["format"];
  let excel1904=false;
  try {
    if (/\.xlsx$/i.test(filename)) {
      const content=Buffer.from(file);
      validateArchive(content);
      const book=new ExcelJSFactory();
      await book.xlsx.load(content as unknown as Parameters<typeof book.xlsx.load>[0]);
      const sheet=book.worksheets[0];
      if (!sheet || sheet.rowCount>MAX_ROWS+1 || sheet.columnCount>MAX_COLS) throw new AppError("validation_error","Vælg et ark med højst 12.000 rækker og 100 kolonner.");
      excel1904=Boolean(book.properties.date1904);
      rows=[];
      sheet.eachRow({includeEmpty:true},row=>{
        rows.push(Array.from({length:sheet.columnCount},(_,i)=>cellValue(row.getCell(i+1).value)));
      });
      format="xlsx";
    } else if (/\.csv$|\.tsv$/i.test(filename)) {
      const content=new TextDecoder("utf-8",{fatal:true}).decode(file);
      rows=parse(content,{delimiter:detectsSeparator(content),bom:true,skip_empty_lines:true,max_record_size:64_000,relax_column_count:true,to:MAX_ROWS+2}) as string[][];
      format="csv";
    } else throw new AppError("validation_error","Vælg en CSV-, TSV- eller XLSX-fil.");
  } catch(error) {
    if (error instanceof AppError) throw error;
    throw new AppError("validation_error","Filen kunne ikke læses som UTF-8 CSV eller et gyldigt Excel-ark.");
  }
  if (rows.length<2 || rows.length>MAX_ROWS+1 || rows.some(row=>row.length>MAX_COLS)) throw new AppError("validation_error","Filen skal have overskrifter og højst 12.000 datarækker og 100 kolonner.");
  const columns=rows[0].map(x=>String(x??"").trim());
  if (columns.some(x=>x.length>100) || new Set(columns.filter(Boolean)).size!==columns.filter(Boolean).length) throw new AppError("validation_error","Brug unikke kolonneoverskrifter på højst 100 tegn.");
  return {columns,rows:rows.slice(1),format,excel1904};
}
export function importDate(value:ImportValue, excel1904=false):string {
  if (value instanceof Date) return value.toISOString().slice(0,10);
  if (typeof value==="number" && Number.isInteger(value) && value>=0 && value<100_000) {
    if(!excel1904 && value===60) throw new Error("Excels fiktive dato 29. februar 1900 kan ikke importeres.");
    const epoch=Temporal.PlainDate.from(excel1904?"1904-01-01":value<60?"1899-12-31":"1899-12-30");
    return epoch.add({days:value}).toString();
  }
  const raw=String(value??"").trim();
  const danish=raw.match(/^(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{4})$/);
  const normalized=danish?`${danish[3]}-${danish[2].padStart(2,"0")}-${danish[1].padStart(2,"0")}`:raw;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) throw new Error("Brug datoformat ÅÅÅÅ-MM-DD eller DD.MM.ÅÅÅÅ.");
  return Temporal.PlainDate.from(normalized).toString();
}
export function importDecimal(value:ImportValue):string {
  let raw=String(value??"").trim().replace(/[\u00A0\u202F ]/g,"");
  if(raw.includes(",")) raw=raw.replace(/\./g,"").replace(",",".");
  if(!/^-?\d{1,15}(?:\.\d{1,8})?$/.test(raw)) throw new Error("Angiv et decimaltal med højst otte decimaler.");
  return raw;
}
export function dayOffset(value:string,days:number):string {
  return Temporal.PlainDate.from(value).add({days}).toString();
}
export type ReportSection={title:string;columns?:string[];rows?:unknown[][];text?:string[]};
export type ReportContent={title:string;preparedAt:string;dataMode:string;scope:Fields;sections:ReportSection[];definitions:string[];sources:string[];limitations:string[]};
const mdText=(val:unknown)=>(val==null?"Ukendt":typeof val==="object"?canonical(val):String(val)).replace(/\|/g,"\\|").replace(/[\r\n]+/g," ").replace(/[<>]/g,x=>x==="<"?"&lt;":"&gt;");
export function reportMarkdown(content:ReportContent):string {
  const lines=[`# ${mdText(content.title)}`,"",`Oprettet ${content.preparedAt}. Dataområde ${content.dataMode}.`,"","## Periode og filtre",""];
  for(const [k,v] of Object.entries(content.scope)) lines.push(`- ${k} — ${mdText(v)}`);
  for(const section of content.sections) {
    lines.push("",`## ${mdText(section.title)}`,"",...(section.text??[]).map(mdText));
    if(section.columns?.length) {
      lines.push("",`| ${section.columns.map(mdText).join(" | ")} |`,`| ${section.columns.map(()=>"---").join(" | ")} |`);
      for(const row of section.rows??[]) lines.push(`| ${row.map(mdText).join(" | ")} |`);
    }
  }
  for (const [name,values] of Object.entries({"Definitioner":content.definitions,"Kilder":content.sources,"Datamangler og begrænsninger":content.limitations})) {
    lines.push("",`## ${name}`,"",...values.map(x=>`- ${mdText(x)}`));
  }
  return lines.join("\n")+"\n";
}
export async function reportXlsx(content:ReportContent):Promise<Uint8Array> {
  const book=new ExcelJSFactory();
  book.creator="Intelligence & Growth";
  book.created=new Date(content.preparedAt);
  function add(name:string,columns:string[],rows:unknown[][]) {
    const safeName=name.replace(/[:*?\\/\[\]]/g," ").slice(0,26);
    const sheet=book.addWorksheet(`${book.worksheets.length+1} ${safeName}`);
    columns.forEach((_,i)=>{sheet.getColumn(i+1).width=32;});
    sheet.addRow(columns.map(safeCell));
    sheet.getRow(1).font={bold:true,color:{argb:"FF312E81"}};
    sheet.views=[{state:"frozen",ySplit:1}];
    for(const row of rows) sheet.addRow(row.map(x=>typeof x==="number"?x:safeCell(x)));
  }
  add("Rapport",["Felt","Værdi"],[["Titel",content.title],["Oprettet",content.preparedAt],["Dataområde",content.dataMode],...Object.entries(content.scope),...content.definitions.map(x=>["Definition",x]),...content.sources.map(x=>["Kilde",x]),...content.limitations.map(x=>["Datamangler",x])]);
  for(const section of content.sections) add(section.title,section.columns??["Forklaring"],section.rows??(section.text??[]).map(x=>[x]));
  return new Uint8Array(await book.xlsx.writeBuffer());
}
export async function reportPdf(content:ReportContent):Promise<Uint8Array> {
  const doc=await PDFDocument.create();
  const font=await doc.embedFont(StandardFonts.Helvetica);
  const bold=await doc.embedFont(StandardFonts.HelveticaBold);
  doc.setTitle(content.title);
  doc.setCreator("Intelligence & Growth");
  const width=595;
  const height=842;
  const margin=46;
  let page=doc.addPage([width,height]);
  let y=height-margin;
  function write(text:string,size=10,emphasis=false) {
    const normal=text.replace(/–|—/g,"-").replace(/[^\x20-\x7E\xA0-\xFF]/gu," ");
    const active=emphasis?bold:font;
    const maxWidth=width-margin*2;
    const words=normal.split(/\s+/).flatMap(word=>word.length>75?word.match(/.{1,64}/g)??[]:[word]);
    let line="";
    const lines:string[]=[];
    for(const word of words) {
      const candidate=line?`${line} ${word}`:word;
      if (line && active.widthOfTextAtSize(candidate,size)>maxWidth) {lines.push(line);line=word;}
      else line=candidate;
    }
    lines.push(line);
    for(const entry of lines){
      if (y<margin+16){page=doc.addPage([width,height]);y=height-margin;}
      if(entry) page.drawText(entry,{x:margin,y,size,font:active,color:emphasis?rgb(.16,.13,.44):rgb(.12,.15,.22)});
      y-=size+5;
    }
  }
  write(content.title,21,true);
  write(`Oprettet ${content.preparedAt} · ${content.dataMode}`);
  for(const [k,v] of Object.entries(content.scope)) write(`${k}: ${mdText(v)}`);
  for(const section of content.sections) {
    y-=12;
    write(section.title,13,true);
    for(const line of section.text??[]) write(line);
    if(section.columns) {
      write(section.columns.join("  ·  "),10,true);
      for(const row of section.rows??[]) write(row.map(mdText).join("  ·  "));
    }
  }
  for(const [heading,values] of Object.entries({"Definitioner":content.definitions,"Kilder":content.sources,"Datamangler og begrænsninger":content.limitations})) {
    y-=12;
    write(heading,13,true);
    for(const line of values) write(`- ${line}`);
  }
  return doc.save();
}
