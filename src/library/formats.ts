export const formats = {
    ddi: { label: "DDI Codebook", extensions: ["xml"] },
    excel: { label: "Excel", extensions: ["xlsx"] },
    sas: { label: "SAS", extensions: ["sas7bdat"] },
    xpt: { label: "SAS Transport", extensions: ["xpt"] },
    spss: { label: "SPSS (.sav)", extensions: ["sav"] },
    zsav: { label: "Compressed SPSS (.zsav)", extensions: ["zsav"] },
    por: { label: "SPSS Portable (.por)", extensions: ["por"] },
    stata: { label: "Stata", extensions: ["dta"] },
    r: { label: "R", extensions: ["rds"] }
};

export type Format = keyof typeof formats;

const inputOnlyExtensions = new Set(["sas7bdat"]);

export function outputExtensions(type: Format): string[] {
    return formats[type].extensions.filter(extension => !inputOnlyExtensions.has(extension));
}

export interface Variable {
    name: string;
    label?: string;
    values: Record<string, string>;
}

export interface SourcePreview {
    revision: SourceRevision;
    variables: Variable[];
}

export interface SourceRevision {
    signature: string;
    externalCsv: boolean;
}

export type ConversionOptions = Partial<{
    encoding: string | null;
    recode: boolean;
    harmonize: boolean;
    chartonum: boolean;
    OS: string;
    embed: boolean;
    version: number;
    agency: string;
    xmlang: string;
    monolang: boolean;
    IDNo: string;
    URI: string;
    subset: string;
}>;
