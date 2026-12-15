import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { Element } from "xml-js";

import { Packer } from "@export/packer/packer";
import { File as Document } from "@file/file";
import { Footer, Header } from "@file/header";
import { INumberingOptions, LevelFormat } from "@file/numbering";
import { Bookmark, ExternalHyperlink, ImageRun, Paragraph, TextRun } from "@file/paragraph";
import { Table, TableCell, TableRow } from "@file/table";
import {
    DocxPackage,
    childElements,
    elementsNamed,
    paragraphTexts,
    visibleText,
} from "@tests/docx-package";
import { hashedId } from "@util/convenience-functions";

import { IPatch, PatchType, patchDocument } from "./from-docx";

// These tests treat patchDocument as a black box: template bytes in, .docx
// bytes out. Every assertion is about the produced package — what Word would
// read — never about intermediate placeholders or helper modules.

const IMAGE_RELATIONSHIP =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image";
const HYPERLINK_RELATIONSHIP =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink";
const NUMBERING_RELATIONSHIP =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering";
const NUMBERING_CONTENT_TYPE =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml";

const decodeBase64 = (base64: string): Uint8Array =>
    Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));

// Real 1x1 PNGs with different pixels, so they hash to different media names.
const RED_PNG = decodeBase64(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
);
const BLUE_PNG = decodeBase64(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC",
);
// Uint8Array.from keeps the bytes in this realm; jsdom's TextEncoder returns
// its own Uint8Array, which toEqual treats as a different type.
const SVG = Uint8Array.from(
    new TextEncoder().encode(
        '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="green"/></svg>',
    ),
);

const png = (data: Uint8Array): ImageRun =>
    new ImageRun({ type: "png", data, transformation: { width: 10, height: 10 } });

const mediaPartFor = (data: Uint8Array, extension: string): string =>
    `word/media/${hashedId(data)}.${extension}`;

const patch = async (
    data: Uint8Array | JSZip,
    patches: Readonly<Record<string, IPatch>>,
    options: {
        readonly numbering?: INumberingOptions;
        readonly onMissingToken?: "throw" | "skip";
    } = {},
): Promise<DocxPackage> =>
    DocxPackage.open(await patchDocument({ outputType: "uint8array", data, patches, ...options }));

/**
 * A template produced by this library: placeholders in the body and in every
 * other patchable story (header, footer, footnote, comment), plus the
 * relationships, styles and default bullet numbering a real package carries.
 * Packer writes an empty relationships part for each of those stories.
 */
const makeTemplate = (
    body: readonly string[] = ["Dear {{inline}}, welcome.", "{{block}}"],
    header: readonly string[] = ["{{header}}"],
): Promise<Uint8Array> =>
    Packer.toUint8Array(
        new Document({
            footnotes: { 1: { children: [new Paragraph("{{footnote}}")] } },
            comments: {
                children: [{ id: 0, author: "Reviewer", children: [new Paragraph("{{comment}}")] }],
            },
            sections: [
                {
                    headers: {
                        default: new Header({ children: header.map((t) => new Paragraph(t)) }),
                    },
                    footers: {
                        default: new Footer({ children: [new Paragraph("{{footer}}")] }),
                    },
                    children: body.map((text) => new Paragraph(text)),
                },
            ],
        }),
    );

const HEADER_PART = "word/header1.xml";

/** Placeholder name and part for each story outside the main body. */
const STORIES = [
    { token: "header", part: HEADER_PART },
    { token: "footer", part: "word/footer1.xml" },
    { token: "footnote", part: "word/footnotes.xml" },
    { token: "comment", part: "word/comments.xml" },
] as const;

const expectCompliant = async (docx: DocxPackage): Promise<void> => {
    expect(await docx.complianceIssues()).toEqual([]);
};

/** Resolves every r:embed in a part and checks it lands on an image part. */
const embeddedImageParts = async (
    docx: DocxPackage,
    sourcePart: string,
): Promise<readonly string[]> => {
    const root = await docx.xml(sourcePart);
    const ids = [...elementsNamed(root, "a:blip"), ...elementsNamed(root, "asvg:svgBlip")].map(
        (blip) => String(blip.attributes?.["r:embed"]),
    );
    const parts: string[] = [];
    for (const id of ids) {
        const relationship = await docx.relationship(sourcePart, id);
        expect(relationship.type).toBe(IMAGE_RELATIONSHIP);
        expect(relationship.external).toBe(false);
        parts.push(relationship.part!);
    }
    return parts;
};

const hyperlinkTargets = async (
    docx: DocxPackage,
    sourcePart: string,
): Promise<readonly { readonly text: string; readonly target: string }[]> => {
    const links: { readonly text: string; readonly target: string }[] = [];
    for (const hyperlink of elementsNamed(await docx.xml(sourcePart), "w:hyperlink")) {
        const relationship = await docx.relationship(
            sourcePart,
            String(hyperlink.attributes?.["r:id"]),
        );
        expect(relationship.type).toBe(HYPERLINK_RELATIONSHIP);
        expect(relationship.external).toBe(true);
        links.push({ text: visibleText(hyperlink), target: relationship.target });
    }
    return links;
};

type ResolvedList = {
    readonly numId: string;
    readonly abstractNumId: string;
    readonly format: string | undefined;
    readonly levelText: string | undefined;
    readonly startOverride: string | undefined;
};

const attributeOf = (element: Element | undefined, name: string): string | undefined => {
    const value = element?.attributes?.[name];
    return value === undefined ? undefined : String(value);
};

const childNamed = (element: Element | undefined, name: string): Element | undefined =>
    element === undefined ? undefined : childElements(element).find((c) => c.name === name);

/**
 * Follows each numbered paragraph's w:numId to its w:num and w:abstractNum
 * and reports the level-0 list definition Word would apply.
 */
const resolvedLists = async (
    docx: DocxPackage,
    sourcePart: string,
): Promise<readonly ResolvedList[]> => {
    const numbering = await docx.xml("word/numbering.xml");
    const nums = elementsNamed(numbering, "w:num");
    const abstractNums = elementsNamed(numbering, "w:abstractNum");

    return elementsNamed(await docx.xml(sourcePart), "w:numId").map((numIdElement) => {
        const numId = attributeOf(numIdElement, "w:val")!;
        const num = nums.find((n) => attributeOf(n, "w:numId") === numId);
        expect(num, `w:numId ${numId} has no w:num definition`).toBeDefined();
        const abstractNumId = attributeOf(childNamed(num, "w:abstractNumId"), "w:val")!;
        const abstractNum = abstractNums.find(
            (a) => attributeOf(a, "w:abstractNumId") === abstractNumId,
        );
        expect(abstractNum, `w:abstractNum ${abstractNumId} is missing`).toBeDefined();
        const level0 = childElements(abstractNum!).find(
            (c) => c.name === "w:lvl" && attributeOf(c, "w:ilvl") === "0",
        );
        const override = childElements(num!).find(
            (c) => c.name === "w:lvlOverride" && attributeOf(c, "w:ilvl") === "0",
        );
        return {
            numId,
            abstractNumId,
            format: attributeOf(childNamed(level0, "w:numFmt"), "w:val"),
            levelText: attributeOf(childNamed(level0, "w:lvlText"), "w:val"),
            startOverride: attributeOf(childNamed(override, "w:startOverride"), "w:val"),
        };
    });
};

/** Asserts the CT_Numbering sequence and id uniqueness of word/numbering.xml. */
const expectWellFormedNumbering = async (docx: DocxPackage): Promise<void> => {
    const root = elementsNamed(await docx.xml("word/numbering.xml"), "w:numbering")[0];
    const order = ["w:numPicBullet", "w:abstractNum", "w:num", "w:numIdMacAtCleanup"];
    const names = childElements(root).map((c) => c.name!);
    const ranks = names.map((name) => order.indexOf(name));
    expect(
        ranks.every((rank) => rank >= 0),
        `unexpected children: ${names.join(", ")}`,
    ).toBe(true);
    expect(ranks, `children out of schema order: ${names.join(", ")}`).toEqual(
        // oxlint-disable-next-line unicorn/no-array-sort -- copy is sorted, not the original
        [...ranks].sort((a, b) => a - b),
    );

    const abstractIds = elementsNamed(root, "w:abstractNum").map((a) =>
        attributeOf(a, "w:abstractNumId"),
    );
    const numIds = elementsNamed(root, "w:num").map((n) => attributeOf(n, "w:numId"));
    expect(new Set(abstractIds).size).toBe(abstractIds.length);
    expect(new Set(numIds).size).toBe(numIds.length);
};

const DECIMAL_LIST: INumberingOptions = {
    config: [
        {
            reference: "steps",
            levels: [{ level: 0, format: LevelFormat.DECIMAL, text: "%1." }],
        },
    ],
};

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/**
 * A hand-written template, used where the scenario cannot come out of this
 * library's own Packer (foreign numbering, leftover placeholders).
 */
const makeRawTemplate = ({
    body,
    numbering,
}: {
    readonly body: string;
    readonly numbering?: string;
}): JSZip => {
    const zip = new JSZip();
    zip.file(
        "[Content_Types].xml",
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Default Extension="xml" ContentType="application/xml"/>
    <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
    ${numbering ? `<Override PartName="/word/numbering.xml" ContentType="${NUMBERING_CONTENT_TYPE}"/>` : ""}
</Types>`,
    );
    zip.file(
        "_rels/.rels",
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
    <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
    );
    zip.file(
        "word/_rels/document.xml.rels",
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
    ${numbering ? `<Relationship Id="rId1" Type="${NUMBERING_RELATIONSHIP}" Target="numbering.xml"/>` : ""}
</Relationships>`,
    );
    zip.file(
        "word/document.xml",
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}"><w:body>${body}</w:body></w:document>`,
    );
    if (numbering) {
        zip.file(
            "word/numbering.xml",
            `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="${W_NS}">${numbering}</w:numbering>`,
        );
    }
    return zip;
};

const textParagraph = (text: string): string => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;

describe("patchDocument output", () => {
    describe("baseline", () => {
        it("starts from a compliant template, so failures below are caused by patching", async () => {
            await expectCompliant(await DocxPackage.open(await makeTemplate()));
        });

        it("produces a compliant package for a plain text patch", async () => {
            const docx = await patch(await makeTemplate(), {
                inline: { type: PatchType.INLINE, children: [new TextRun("Ada")] },
                block: { type: PatchType.BLOCK, children: [new Paragraph("Signed.")] },
                header: { type: PatchType.INLINE, children: [new TextRun("Confidential")] },
            });

            expect(paragraphTexts(await docx.xml("word/document.xml"))).toEqual(
                expect.arrayContaining(["Dear Ada, welcome.", "Signed."]),
            );
            expect(paragraphTexts(await docx.xml(HEADER_PART))).toContain("Confidential");
            await expectCompliant(docx);
        });
    });

    describe("images", () => {
        it("embeds an inline image: the r:embed resolves to the stored PNG bytes", async () => {
            const docx = await patch(
                await makeTemplate(),
                { inline: { type: PatchType.INLINE, children: [png(RED_PNG)] } },
                { onMissingToken: "skip" },
            );

            const parts = await embeddedImageParts(docx, "word/document.xml");
            expect(parts).toEqual([mediaPartFor(RED_PNG, "png")]);
            expect(await docx.partBytes(parts[0])).toEqual(RED_PNG);
            expect(await docx.contentTypeOf(parts[0])).toBe("image/png");
            await expectCompliant(docx);
        });

        it("embeds an image inside a block paragraph", async () => {
            const docx = await patch(
                await makeTemplate(),
                {
                    block: {
                        type: PatchType.BLOCK,
                        children: [
                            new Paragraph({ children: [new TextRun("Logo: "), png(RED_PNG)] }),
                        ],
                    },
                },
                { onMissingToken: "skip" },
            );

            const parts = await embeddedImageParts(docx, "word/document.xml");
            expect(parts).toEqual([mediaPartFor(RED_PNG, "png")]);
            expect(await docx.partBytes(parts[0])).toEqual(RED_PNG);
            await expectCompliant(docx);
        });

        it("gives two different images their own relationship and media part", async () => {
            const docx = await patch(
                await makeTemplate(),
                {
                    inline: { type: PatchType.INLINE, children: [png(RED_PNG)] },
                    block: {
                        type: PatchType.BLOCK,
                        children: [new Paragraph({ children: [png(BLUE_PNG)] })],
                    },
                },
                { onMissingToken: "skip" },
            );

            const root = await docx.xml("word/document.xml");
            const ids = elementsNamed(root, "a:blip").map((b) => b.attributes?.["r:embed"]);
            expect(new Set(ids).size).toBe(2);

            const parts = await embeddedImageParts(docx, "word/document.xml");
            expect(parts).toHaveLength(2);
            expect(new Set(parts)).toEqual(
                new Set([mediaPartFor(RED_PNG, "png"), mediaPartFor(BLUE_PNG, "png")]),
            );
            expect(await docx.partBytes(mediaPartFor(RED_PNG, "png"))).toEqual(RED_PNG);
            expect(await docx.partBytes(mediaPartFor(BLUE_PNG, "png"))).toEqual(BLUE_PNG);
            await expectCompliant(docx);
        });

        it("stores an image used several times only once", async () => {
            const docx = await patch(
                await makeTemplate(),
                {
                    inline: { type: PatchType.INLINE, children: [png(RED_PNG)] },
                    block: {
                        type: PatchType.BLOCK,
                        children: [new Paragraph({ children: [png(RED_PNG), png(RED_PNG)] })],
                    },
                },
                { onMissingToken: "skip" },
            );

            const parts = await embeddedImageParts(docx, "word/document.xml");
            expect(parts).toHaveLength(3);
            expect(new Set(parts)).toEqual(new Set([mediaPartFor(RED_PNG, "png")]));
            expect(docx.partNames.filter((p) => p.startsWith("word/media/"))).toEqual([
                mediaPartFor(RED_PNG, "png"),
            ]);
            await expectCompliant(docx);
        });

        it("stays compliant when a later patch removes an image an earlier patch inserted", async () => {
            const docx = await patch(makeRawTemplate({ body: textParagraph("{{first}}") }), {
                first: {
                    type: PatchType.INLINE,
                    children: [png(RED_PNG), new TextRun("{{second}}")],
                },
                second: { type: PatchType.BLOCK, children: [new Paragraph("replaced")] },
            });

            expect(paragraphTexts(await docx.xml("word/document.xml"))).toEqual(["replaced"]);
            expect(await embeddedImageParts(docx, "word/document.xml")).toEqual([]);
            await expectCompliant(docx);
        });

        it.each(STORIES)(
            "relates an image patched into the $token from that part's own relationships",
            async ({ token, part }) => {
                const template = await DocxPackage.open(await makeTemplate());
                const documentRelationshipsBefore =
                    await template.relationships("word/document.xml");

                const docx = await patch(
                    template.bytes,
                    { [token]: { type: PatchType.INLINE, children: [png(BLUE_PNG)] } },
                    { onMissingToken: "skip" },
                );

                const parts = await embeddedImageParts(docx, part);
                expect(parts).toEqual([mediaPartFor(BLUE_PNG, "png")]);
                expect(await docx.partBytes(parts[0])).toEqual(BLUE_PNG);
                expect(await docx.relationships("word/document.xml")).toEqual(
                    documentRelationshipsBefore,
                );
                await expectCompliant(docx);
            },
        );

        it("stores an SVG with its raster fallback, both resolvable", async () => {
            const docx = await patch(
                await makeTemplate(),
                {
                    inline: {
                        type: PatchType.INLINE,
                        children: [
                            new ImageRun({
                                type: "svg",
                                data: SVG,
                                fallback: { type: "png", data: RED_PNG },
                                transformation: { width: 10, height: 10 },
                            }),
                        ],
                    },
                },
                { onMissingToken: "skip" },
            );

            const parts = await embeddedImageParts(docx, "word/document.xml");
            expect(new Set(parts)).toEqual(
                new Set([mediaPartFor(SVG, "svg"), mediaPartFor(RED_PNG, "png")]),
            );
            expect(await docx.partBytes(mediaPartFor(SVG, "svg"))).toEqual(SVG);
            expect(await docx.partBytes(mediaPartFor(RED_PNG, "png"))).toEqual(RED_PNG);
            expect(await docx.contentTypeOf(mediaPartFor(SVG, "svg"))).toBe("image/svg+xml");
            await expectCompliant(docx);
        });

        it("declares image content types in a template that has none", async () => {
            const docx = await patch(makeRawTemplate({ body: textParagraph("{{slot}}") }), {
                slot: {
                    type: PatchType.INLINE,
                    children: [
                        new ImageRun({
                            type: "svg",
                            data: SVG,
                            fallback: { type: "png", data: RED_PNG },
                            transformation: { width: 10, height: 10 },
                        }),
                    ],
                },
            });

            expect(await docx.contentTypeOf(mediaPartFor(SVG, "svg"))).toBe("image/svg+xml");
            expect(await docx.contentTypeOf(mediaPartFor(RED_PNG, "png"))).toBe("image/png");
            await expectCompliant(docx);
        });

        it("keeps a template's existing image and relationships intact", async () => {
            const templateBytes = await Packer.toUint8Array(
                new Document({
                    sections: [
                        {
                            children: [
                                new Paragraph({ children: [png(RED_PNG)] }),
                                new Paragraph("{{slot}}"),
                            ],
                        },
                    ],
                }),
            );
            const template = await DocxPackage.open(templateBytes);
            const relationshipsBefore = await template.relationships("word/document.xml");

            const docx = await patch(templateBytes, {
                slot: { type: PatchType.INLINE, children: [png(BLUE_PNG)] },
            });

            const relationshipsAfter = await docx.relationships("word/document.xml");
            expect(relationshipsAfter).toEqual(expect.arrayContaining([...relationshipsBefore]));
            expect(relationshipsAfter).toHaveLength(relationshipsBefore.length + 1);

            const parts = await embeddedImageParts(docx, "word/document.xml");
            expect(parts).toEqual([mediaPartFor(RED_PNG, "png"), mediaPartFor(BLUE_PNG, "png")]);
            expect(await docx.partBytes(mediaPartFor(RED_PNG, "png"))).toEqual(RED_PNG);
            expect(await docx.partBytes(mediaPartFor(BLUE_PNG, "png"))).toEqual(BLUE_PNG);
            await expectCompliant(docx);
        });

        it("leaves visible text that looks like an internal image reference untouched", async () => {
            const lookalike = `rId{${hashedId(RED_PNG)}.png}`;
            const docx = await patch(
                await makeTemplate([`Literal ${lookalike} text`, "{{block}}"]),
                {
                    block: {
                        type: PatchType.BLOCK,
                        children: [new Paragraph({ children: [png(RED_PNG)] })],
                    },
                },
                { onMissingToken: "skip" },
            );

            expect(paragraphTexts(await docx.xml("word/document.xml"))).toContain(
                `Literal ${lookalike} text`,
            );
            await expectCompliant(docx);
        });
    });

    describe("hyperlinks", () => {
        const link = (text: string, url: string): ExternalHyperlink =>
            new ExternalHyperlink({ children: [new TextRun(text)], link: url });

        it("relates inline and block hyperlinks as external targets", async () => {
            const docx = await patch(
                await makeTemplate(),
                {
                    inline: {
                        type: PatchType.INLINE,
                        children: [link("inline link", "https://example.com/inline")],
                    },
                    block: {
                        type: PatchType.BLOCK,
                        children: [
                            new Paragraph({
                                children: [link("block link", "https://example.com/block?a=1&b=2")],
                            }),
                        ],
                    },
                },
                { onMissingToken: "skip" },
            );

            expect(await hyperlinkTargets(docx, "word/document.xml")).toEqual(
                expect.arrayContaining([
                    { text: "inline link", target: "https://example.com/inline" },
                    { text: "block link", target: "https://example.com/block?a=1&b=2" },
                ]),
            );
            await expectCompliant(docx);
        });

        // Inline hyperlinks are recorded by the patcher itself; block ones are
        // resolved while the patch paragraph renders. Both must land in the
        // story's own relationships part.
        it.each(
            STORIES.flatMap(({ token, part }) =>
                (["inline", "block"] as const).map((placement) => ({ token, part, placement })),
            ),
        )(
            "relates a $placement hyperlink patched into the $token from that part's relationships",
            async ({ token, part, placement }) => {
                const url = `https://example.com/${token}/${placement}`;
                const docx = await patch(
                    await makeTemplate(),
                    {
                        [token]:
                            placement === "inline"
                                ? { type: PatchType.INLINE, children: [link("story link", url)] }
                                : {
                                      type: PatchType.BLOCK,
                                      children: [
                                          new Paragraph({ children: [link("story link", url)] }),
                                      ],
                                  },
                    },
                    { onMissingToken: "skip" },
                );

                expect(await hyperlinkTargets(docx, part)).toEqual([
                    { text: "story link", target: url },
                ]);
                await expectCompliant(docx);
            },
        );

        it("adds no relationship for a hyperlink whose placeholder is absent", async () => {
            const template = await DocxPackage.open(await makeTemplate());
            const docx = await patch(
                template.bytes,
                {
                    missing: {
                        type: PatchType.INLINE,
                        children: [link("never placed", "https://example.com/missing")],
                    },
                },
                { onMissingToken: "skip" },
            );

            for (const part of ["word/document.xml", ...STORIES.map((story) => story.part)]) {
                expect(await docx.relationships(part)).toEqual(await template.relationships(part));
            }
            await expectCompliant(docx);
        });
    });

    describe("numbering", () => {
        const numbered = (text: string, instance = 0, reference = "steps"): Paragraph =>
            new Paragraph({ text, numbering: { reference, level: 0, instance } });

        it("numbers patched paragraphs with the configured list, merged into the template's numbering", async () => {
            const template = await DocxPackage.open(await makeTemplate());
            const templateNumbering = await template.xml("word/numbering.xml");
            const templateNums = elementsNamed(templateNumbering, "w:num");

            const docx = await patch(
                template.bytes,
                {
                    block: {
                        type: PatchType.BLOCK,
                        children: [numbered("first"), numbered("second")],
                    },
                },
                { numbering: DECIMAL_LIST, onMissingToken: "skip" },
            );

            const lists = await resolvedLists(docx, "word/document.xml");
            expect(lists).toHaveLength(2);
            expect(new Set(lists.map((l) => l.numId)).size).toBe(1);
            expect(lists[0]).toMatchObject({ format: "decimal", levelText: "%1." });

            // The template's own list definitions survive unchanged.
            const numberingAfter = await docx.xml("word/numbering.xml");
            for (const num of templateNums) {
                expect(elementsNamed(numberingAfter, "w:num")).toContainEqual(num);
            }
            await expectWellFormedNumbering(docx);
            await expectCompliant(docx);
        });

        it("restarts separate instances of the same list", async () => {
            const docx = await patch(
                await makeTemplate(),
                {
                    block: {
                        type: PatchType.BLOCK,
                        children: [numbered("a", 1), numbered("b", 1), numbered("c", 2)],
                    },
                },
                { numbering: DECIMAL_LIST, onMissingToken: "skip" },
            );

            const [a, b, c] = await resolvedLists(docx, "word/document.xml");
            expect(a.numId).toBe(b.numId);
            expect(c.numId).not.toBe(a.numId);
            expect(c.abstractNumId).toBe(a.abstractNumId);
            expect(a.startOverride).toBe("1");
            expect(c.startOverride).toBe("1");
            await expectWellFormedNumbering(docx);
            await expectCompliant(docx);
        });

        it("numbers a list patched into a header", async () => {
            const docx = await patch(
                await makeTemplate(),
                { header: { type: PatchType.BLOCK, children: [numbered("header item")] } },
                { numbering: DECIMAL_LIST, onMissingToken: "skip" },
            );

            const [list] = await resolvedLists(docx, HEADER_PART);
            expect(list).toMatchObject({ format: "decimal", levelText: "%1." });
            await expectCompliant(docx);
        });

        it("resolves a bullet paragraph to a bullet list", async () => {
            const docx = await patch(
                await makeTemplate(),
                {
                    block: {
                        type: PatchType.BLOCK,
                        children: [new Paragraph({ text: "point", bullet: { level: 0 } })],
                    },
                },
                { onMissingToken: "skip" },
            );

            const [list] = await resolvedLists(docx, "word/document.xml");
            expect(list.format).toBe("bullet");
            await expectWellFormedNumbering(docx);
            await expectCompliant(docx);
        });

        it("supports references containing regular-expression characters", async () => {
            const reference = "c++ (draft) [v1.*]";
            const docx = await patch(
                await makeTemplate(),
                { block: { type: PatchType.BLOCK, children: [numbered("item", 0, reference)] } },
                {
                    numbering: {
                        config: [
                            {
                                reference,
                                levels: [
                                    { level: 0, format: LevelFormat.LOWER_ROMAN, text: "%1)" },
                                ],
                            },
                        ],
                    },
                    onMissingToken: "skip",
                },
            );

            const [list] = await resolvedLists(docx, "word/document.xml");
            expect(list).toMatchObject({ format: "lowerRoman", levelText: "%1)" });
            await expectCompliant(docx);
        });

        it("keeps schema order when merging into numbering that ends with w:numIdMacAtCleanup", async () => {
            const template = makeRawTemplate({
                body: textParagraph("{{list}}"),
                numbering: `
                    <w:abstractNum w:abstractNumId="7"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="upperLetter"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/></w:lvl></w:abstractNum>
                    <w:num w:numId="9"><w:abstractNumId w:val="7"/></w:num>
                    <w:numIdMacAtCleanup w:val="9"/>`,
            });

            const docx = await patch(
                template,
                { list: { type: PatchType.BLOCK, children: [numbered("one")] } },
                { numbering: DECIMAL_LIST },
            );

            const [list] = await resolvedLists(docx, "word/document.xml");
            expect(Number(list.numId)).toBeGreaterThan(9);
            expect(Number(list.abstractNumId)).toBeGreaterThan(7);
            expect(list).toMatchObject({ format: "decimal", levelText: "%1." });
            await expectWellFormedNumbering(docx);
            await expectCompliant(docx);
        });

        it("creates numbering.xml, its content type and its relationship when the template has none", async () => {
            const docx = await patch(
                makeRawTemplate({ body: textParagraph("{{list}}") }),
                { list: { type: PatchType.BLOCK, children: [numbered("one")] } },
                { numbering: DECIMAL_LIST },
            );

            expect(await docx.contentTypeOf("word/numbering.xml")).toBe(NUMBERING_CONTENT_TYPE);
            const numberingRelationships = (await docx.relationships("word/document.xml")).filter(
                (r) => r.type === NUMBERING_RELATIONSHIP,
            );
            expect(numberingRelationships.map((r) => r.part)).toEqual(["word/numbering.xml"]);

            const [list] = await resolvedLists(docx, "word/document.xml");
            expect(list).toMatchObject({ format: "decimal", levelText: "%1." });
            await expectWellFormedNumbering(docx);
            await expectCompliant(docx);
        });

        it("resolves a numbering placeholder left in a patched part by an earlier patch run", async () => {
            const leftover = `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="{steps-4}"/></w:numPr></w:pPr><w:r><w:t>left over</w:t></w:r></w:p>`;
            const docx = await patch(
                makeRawTemplate({ body: `${leftover}${textParagraph("{{slot}}")}` }),
                { slot: { type: PatchType.INLINE, children: [new TextRun("filled")] } },
                { numbering: DECIMAL_LIST },
            );

            const [list] = await resolvedLists(docx, "word/document.xml");
            expect(list).toMatchObject({ format: "decimal", levelText: "%1." });
            await expectWellFormedNumbering(docx);
            await expectCompliant(docx);
        });

        it("resolves a leftover numbering placeholder in a part no patch touches", async () => {
            const leftover = `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="{steps-4}"/></w:numPr></w:pPr><w:r><w:t>left over</w:t></w:r></w:p>`;
            const docx = await patch(
                makeRawTemplate({ body: leftover }),
                {},
                { numbering: DECIMAL_LIST },
            );

            const [list] = await resolvedLists(docx, "word/document.xml");
            expect(list).toMatchObject({ format: "decimal", levelText: "%1." });
            expect(paragraphTexts(await docx.xml("word/document.xml"))).toEqual(["left over"]);
            await expectWellFormedNumbering(docx);
            await expectCompliant(docx);
        });

        it("resolves a leftover bullet placeholder without a numbering option", async () => {
            const leftover = `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="{default-bullet-numbering-2}"/></w:numPr></w:pPr><w:r><w:t>left over</w:t></w:r></w:p>`;
            const docx = await patch(makeRawTemplate({ body: leftover }), {});

            const [list] = await resolvedLists(docx, "word/document.xml");
            expect(list).toMatchObject({ format: "bullet" });
            await expectWellFormedNumbering(docx);
            await expectCompliant(docx);
        });

        it("rejects a leftover numbering placeholder whose reference is not configured", async () => {
            const leftover = `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="{steps-4}"/></w:numPr></w:pPr><w:r><w:t>left over</w:t></w:r></w:p>`;
            await expect(patch(makeRawTemplate({ body: leftover }), {})).rejects.toThrowError(
                /Could not resolve numbering reference\(s\) \{steps-4\}/,
            );
        });

        it("leaves visible text that looks like a numbering placeholder untouched", async () => {
            const docx = await patch(
                await makeTemplate(["Literal {steps-0} text", "{{block}}"]),
                { block: { type: PatchType.BLOCK, children: [numbered("item")] } },
                { numbering: DECIMAL_LIST, onMissingToken: "skip" },
            );

            expect(paragraphTexts(await docx.xml("word/document.xml"))).toContain(
                "Literal {steps-0} text",
            );
            await expectCompliant(docx);
        });

        it("adds no numbering when no patched content is numbered", async () => {
            const template = makeRawTemplate({ body: textParagraph("{{slot}}") });
            const docx = await patch(
                template,
                { slot: { type: PatchType.INLINE, children: [new TextRun("plain")] } },
                { numbering: DECIMAL_LIST },
            );

            expect(docx.has("word/numbering.xml")).toBe(false);
            expect(
                (await docx.relationships("word/document.xml")).some(
                    (r) => r.type === NUMBERING_RELATIONSHIP,
                ),
            ).toBe(false);
            await expectCompliant(docx);
        });
    });

    describe("package-wide ids", () => {
        // Word requires drawing (wp:docPr) ids to be unique across the whole
        // document, and bookmark ids to pair up uniquely; the package
        // validator only checks bookmarks per part, so assert both here.
        it("keeps drawing and bookmark ids unique across every part", async () => {
            const template = await Packer.toUint8Array(
                new Document({
                    sections: [
                        {
                            headers: {
                                default: new Header({
                                    children: [
                                        new Paragraph({ children: [png(RED_PNG)] }),
                                        new Paragraph("{{header}}"),
                                    ],
                                }),
                            },
                            children: [
                                new Paragraph({
                                    children: [
                                        png(RED_PNG),
                                        new Bookmark({
                                            id: "existing",
                                            children: [new TextRun("kept")],
                                        }),
                                    ],
                                }),
                                new Paragraph("{{block}}"),
                            ],
                        },
                    ],
                }),
            );

            const docx = await patch(template, {
                block: {
                    type: PatchType.BLOCK,
                    children: [
                        new Paragraph({
                            children: [
                                png(BLUE_PNG),
                                png(RED_PNG),
                                new Bookmark({ id: "added", children: [new TextRun("new")] }),
                            ],
                        }),
                    ],
                },
                header: { type: PatchType.INLINE, children: [png(BLUE_PNG)] },
            });

            const drawingIds: string[] = [];
            const bookmarkIds: string[] = [];
            for (const part of docx.partNames) {
                if (!part.startsWith("word/") || !part.endsWith(".xml")) {
                    continue;
                }
                const root = await docx.xml(part);
                drawingIds.push(
                    ...elementsNamed(root, "wp:docPr").map((e) => attributeOf(e, "id")!),
                );
                bookmarkIds.push(
                    ...elementsNamed(root, "w:bookmarkStart").map((e) => attributeOf(e, "w:id")!),
                );
            }

            expect(drawingIds).toHaveLength(5);
            expect(new Set(drawingIds).size).toBe(drawingIds.length);
            expect(bookmarkIds).toHaveLength(2);
            expect(new Set(bookmarkIds).size).toBe(bookmarkIds.length);
            await expectCompliant(docx);
        });
    });

    describe("section breaks", () => {
        // A section's page setup lives in a w:sectPr inside the section's last
        // paragraph. When that paragraph is the placeholder of a block patch,
        // the section break must move onto the content that replaces it.
        const LANDSCAPE_BREAK = `<w:sectPr><w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/></w:sectPr>`;
        const templateWithSectionPlaceholder = (): JSZip =>
            makeRawTemplate({
                body: `<w:p><w:pPr><w:jc w:val="center"/>${LANDSCAPE_BREAK}</w:pPr><w:r><w:t>{{slot}}</w:t></w:r></w:p>${textParagraph("next section")}<w:sectPr/>`,
            });

        /** Top-level body blocks, and the paragraph-level section break with the text of its paragraph. */
        const sectionBreak = async (
            docx: DocxPackage,
        ): Promise<{
            readonly blocks: readonly string[];
            readonly orientation: string | undefined;
            readonly paragraphText: string;
        }> => {
            const body = elementsNamed(await docx.xml("word/document.xml"), "w:body")[0];
            const carriers = childElements(body).filter((block) =>
                childElements(childNamed(block, "w:pPr") ?? {}).some((c) => c.name === "w:sectPr"),
            );
            expect(carriers).toHaveLength(1);
            const sectPr = childNamed(childNamed(carriers[0], "w:pPr"), "w:sectPr");
            return {
                blocks: childElements(body).map((block) => block.name!),
                orientation: attributeOf(childNamed(sectPr, "w:pgSz"), "w:orient"),
                paragraphText: visibleText(carriers[0]),
            };
        };

        it("moves the section break onto the last inserted paragraph", async () => {
            const docx = await patch(templateWithSectionPlaceholder(), {
                slot: {
                    type: PatchType.BLOCK,
                    children: [new Paragraph("A"), new Paragraph("B")],
                },
            });

            expect(await sectionBreak(docx)).toEqual({
                blocks: ["w:p", "w:p", "w:p", "w:sectPr"],
                orientation: "landscape",
                paragraphText: "B",
            });
            await expectCompliant(docx);
        });

        it("keeps the inserted paragraph's own properties in schema order", async () => {
            const docx = await patch(templateWithSectionPlaceholder(), {
                slot: {
                    type: PatchType.BLOCK,
                    children: [
                        new Paragraph({
                            text: "styled",
                            alignment: "right",
                            run: { bold: true },
                        }),
                    ],
                },
            });

            const { orientation, paragraphText } = await sectionBreak(docx);
            expect({ orientation, paragraphText }).toEqual({
                orientation: "landscape",
                paragraphText: "styled",
            });
            // The template paragraph's own alignment is replaced, not carried over.
            const jc = elementsNamed(await docx.xml("word/document.xml"), "w:jc").map((e) =>
                attributeOf(e, "w:val"),
            );
            expect(jc).toEqual(["right"]);
            await expectCompliant(docx);
        });

        it("adds a paragraph to carry the section break after an inserted table", async () => {
            const docx = await patch(templateWithSectionPlaceholder(), {
                slot: {
                    type: PatchType.BLOCK,
                    children: [
                        new Table({
                            rows: [
                                new TableRow({
                                    children: [
                                        new TableCell({ children: [new Paragraph("cell")] }),
                                    ],
                                }),
                            ],
                        }),
                    ],
                },
            });

            expect(await sectionBreak(docx)).toEqual({
                blocks: ["w:tbl", "w:p", "w:p", "w:sectPr"],
                orientation: "landscape",
                paragraphText: "",
            });
            await expectCompliant(docx);
        });

        it("keeps the section break when the patch inserts nothing", async () => {
            const docx = await patch(templateWithSectionPlaceholder(), {
                slot: { type: PatchType.BLOCK, children: [] },
            });

            expect(await sectionBreak(docx)).toEqual({
                blocks: ["w:p", "w:p", "w:sectPr"],
                orientation: "landscape",
                paragraphText: "",
            });
            await expectCompliant(docx);
        });

        it("keeps the section break on an inline patch", async () => {
            const docx = await patch(templateWithSectionPlaceholder(), {
                slot: { type: PatchType.INLINE, children: [new TextRun("inline")] },
            });

            expect(await sectionBreak(docx)).toEqual({
                blocks: ["w:p", "w:p", "w:sectPr"],
                orientation: "landscape",
                paragraphText: "inline",
            });
            await expectCompliant(docx);
        });
    });

    describe("patching an already patched document", () => {
        it("stays compliant with fresh, non-colliding ids on a second run", async () => {
            const first = await patch(
                await makeTemplate(["{{one}}", "{{two}}"], ["{{header}}"]),
                {
                    one: {
                        type: PatchType.BLOCK,
                        children: [
                            new Paragraph({
                                numbering: { reference: "steps", level: 0 },
                                children: [png(RED_PNG), new TextRun("first run")],
                            }),
                        ],
                    },
                },
                { numbering: DECIMAL_LIST, onMissingToken: "skip" },
            );
            await expectCompliant(first);
            const [firstList] = await resolvedLists(first, "word/document.xml");

            const second = await patch(
                first.bytes,
                {
                    two: {
                        type: PatchType.BLOCK,
                        children: [
                            new Paragraph({
                                numbering: { reference: "steps", level: 0 },
                                children: [
                                    png(BLUE_PNG),
                                    new ExternalHyperlink({
                                        children: [new TextRun("second run")],
                                        link: "https://example.com/second",
                                    }),
                                ],
                            }),
                        ],
                    },
                },
                { numbering: DECIMAL_LIST, onMissingToken: "skip" },
            );

            const lists = await resolvedLists(second, "word/document.xml");
            expect(lists).toHaveLength(2);
            expect(lists[0].numId).toBe(firstList.numId);
            expect(lists[1].numId).not.toBe(firstList.numId);
            for (const list of lists) {
                expect(list).toMatchObject({ format: "decimal", levelText: "%1." });
            }

            const parts = await embeddedImageParts(second, "word/document.xml");
            expect(parts).toEqual([mediaPartFor(RED_PNG, "png"), mediaPartFor(BLUE_PNG, "png")]);
            expect(await hyperlinkTargets(second, "word/document.xml")).toEqual([
                { text: "second run", target: "https://example.com/second" },
            ]);
            await expectWellFormedNumbering(second);
            await expectCompliant(second);
        });
    });
});
