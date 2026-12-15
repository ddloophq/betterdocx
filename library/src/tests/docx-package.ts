import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import JSZip from "jszip";
import { Element, xml2js } from "xml-js";

import { validateDocxPackage } from "@export/packer/package-validator";

import { prepareWmlForXsd } from "./prepare-wml-for-xsd";

const WML_SCHEMA = resolve(import.meta.dirname, "../../ooxml-schemas/microsoft/wml-2010.xsd");

// Roots declared by the bundled WML schema; other parts are covered only by
// the package-consistency validator.
const SCHEMA_ROOTS: ReadonlySet<string> = new Set([
    "document",
    "hdr",
    "ftr",
    "footnotes",
    "endnotes",
    "comments",
    "numbering",
    "styles",
    "settings",
]);

export type PackageRelationship = {
    readonly id: string;
    readonly type: string;
    readonly target: string;
    readonly external: boolean;
    /** Package part the relationship points at; undefined for external targets. */
    readonly part?: string;
};

const localName = (name: string | undefined): string => name?.split(":").at(-1) ?? "";

export const elementsNamed = (root: Element, name: string): readonly Element[] => {
    const found: Element[] = [];
    const walk = (element: Element): void => {
        if (element.type === "element" && element.name === name) {
            found.push(element);
        }
        for (const child of element.elements ?? []) {
            walk(child);
        }
    };
    walk(root);
    return found;
};

export const childElements = (element: Element): readonly Element[] =>
    (element.elements ?? []).filter((child) => child.type === "element");

/** Concatenated visible text of every w:t inside the element. */
export const visibleText = (element: Element): string =>
    elementsNamed(element, "w:t")
        .flatMap((text) => text.elements ?? [])
        .map((node) => String(node.text ?? ""))
        .join("");

export const paragraphTexts = (root: Element): readonly string[] =>
    elementsNamed(root, "w:p").map(visibleText);

const relationshipsPartFor = (sourcePart: string): string => {
    const slash = sourcePart.lastIndexOf("/");
    return `${sourcePart.slice(0, slash + 1)}_rels/${sourcePart.slice(slash + 1)}.rels`;
};

const resolveTarget = (sourcePart: string, target: string): string => {
    const output = target.startsWith("/") ? [] : sourcePart.split("/").slice(0, -1);
    for (const segment of target.replace(/^\/+/, "").split("/")) {
        if (segment === "..") {
            output.pop();
        } else if (segment !== "" && segment !== ".") {
            output.push(segment);
        }
    }
    return output.join("/");
};

/** Read-only view over a generated .docx used to assert on observable output. */
export class DocxPackage {
    private constructor(
        private readonly zip: JSZip,
        public readonly bytes: Uint8Array,
    ) {}

    public static async open(bytes: Uint8Array): Promise<DocxPackage> {
        return new DocxPackage(await JSZip.loadAsync(bytes), bytes);
    }

    public get partNames(): readonly string[] {
        return Object.values(this.zip.files)
            .filter((entry) => !entry.dir)
            .map((entry) => entry.name);
    }

    public has(part: string): boolean {
        return this.zip.file(part) !== null;
    }

    public async text(part: string): Promise<string> {
        const file = this.zip.file(part);
        if (!file) {
            throw new Error(`Package has no part '${part}'.`);
        }
        return file.async("text");
    }

    public async partBytes(part: string): Promise<Uint8Array> {
        const file = this.zip.file(part);
        if (!file) {
            throw new Error(`Package has no part '${part}'.`);
        }
        return file.async("uint8array");
    }

    public async xml(part: string): Promise<Element> {
        return xml2js(await this.text(part), { compact: false }) as Element;
    }

    public async relationships(sourcePart: string): Promise<readonly PackageRelationship[]> {
        const relsPart = relationshipsPartFor(sourcePart);
        if (!this.has(relsPart)) {
            return [];
        }
        return elementsNamed(await this.xml(relsPart), "Relationship").map((element) => {
            const attributes = element.attributes ?? {};
            const target = String(attributes.Target);
            const external = String(attributes.TargetMode ?? "").toLowerCase() === "external";
            return {
                id: String(attributes.Id),
                type: String(attributes.Type),
                target,
                external,
                part: external ? undefined : resolveTarget(sourcePart, target),
            };
        });
    }

    /** Resolves a relationship id used inside `sourcePart`, failing if it is unknown. */
    public async relationship(sourcePart: string, id: string): Promise<PackageRelationship> {
        const relationship = (await this.relationships(sourcePart)).find((r) => r.id === id);
        if (!relationship) {
            throw new Error(`'${sourcePart}' references unknown relationship '${id}'.`);
        }
        return relationship;
    }

    public async contentTypeOf(part: string): Promise<string | undefined> {
        const types = await this.xml("[Content_Types].xml");
        const override = elementsNamed(types, "Override").find(
            (element) => String(element.attributes?.PartName).replace(/^\//, "") === part,
        );
        if (override) {
            return String(override.attributes?.ContentType);
        }
        const extension = part.slice(part.lastIndexOf(".") + 1).toLowerCase();
        const fallback = elementsNamed(types, "Default").find(
            (element) => String(element.attributes?.Extension).toLowerCase() === extension,
        );
        return fallback ? String(fallback.attributes?.ContentType) : undefined;
    }

    /** Validates WML parts against the bundled ISO/Microsoft schema with xmllint. */
    public async schemaErrors(): Promise<readonly string[]> {
        const parts: { readonly part: string; readonly xml: string }[] = [];
        for (const part of this.partNames) {
            if (!part.startsWith("word/") || !part.endsWith(".xml") || part.includes("/_rels/")) {
                continue;
            }
            const xml = await this.text(part);
            const root = (xml2js(xml, { compact: false }) as Element).elements?.find(
                (element) => element.type === "element",
            );
            if (SCHEMA_ROOTS.has(localName(root?.name))) {
                parts.push({ part, xml: prepareWmlForXsd(xml) });
            }
        }
        if (parts.length === 0) {
            return [];
        }

        const directory = mkdtempSync(join(tmpdir(), "betterdocx-xsd-"));
        try {
            const files = parts.map(({ part, xml }) => {
                const file = join(directory, part.replaceAll("/", "__"));
                writeFileSync(file, xml);
                return file;
            });
            const result = spawnSync("xmllint", ["--noout", "--schema", WML_SCHEMA, ...files], {
                encoding: "utf8",
            });
            if (result.error) {
                throw new Error(
                    `xmllint is required to check WML schema compliance (install libxml2-utils): ${result.error.message}`,
                );
            }
            return result.stderr
                .split("\n")
                .filter((line) => line.trim() !== "" && !line.endsWith(" validates"))
                .map((line) => line.replaceAll(`${directory}/`, "").replaceAll("__", "/"));
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }

    /** Every OPC consistency issue and WML schema error, formatted for a readable diff. */
    public async complianceIssues(): Promise<readonly string[]> {
        const packageIssues = (await validateDocxPackage(this.bytes)).map(
            (issue) => `${issue.code}${issue.part ? ` (${issue.part})` : ""}: ${issue.message}`,
        );
        return [...packageIssues, ...(await this.schemaErrors())];
    }
}
