import xml from "xml";
import { Element, js2xml } from "xml-js";

import { Formatter } from "@export/formatter";
import { DocumentAttributeNamespaces } from "@file/document";
import { FileChild } from "@file/file-child";
import { Media } from "@file/media";
import { AbstractNumbering, INumberingOptions, Numbering } from "@file/numbering";
import { ConcreteHyperlink, ExternalHyperlink, ParagraphChild } from "@file/paragraph";
import { TargetModeType } from "@file/relationships/relationship/relationship";
import {
    IContext,
    IRenderIdService,
    XmlComponent,
    createRenderSession,
} from "@file/xml-components";
import { uniqueId } from "@util/convenience-functions";
import { OutputByType, OutputType } from "@util/output-type";

import { appendContentType, appendOverrideContentType } from "./content-types-manager";
import { InputDataType, loadZip } from "./input-normalizer";
import {
    appendRelationship,
    getNextRelationshipIndex,
    getOrAppendRelationship,
} from "./relationship-manager";
import { replacer } from "./replacer";
import { TextLocationIndex } from "./text-location-index";
import { TokenNotFoundError } from "./token-not-found-error";
import { getFirstLevelElements, readZipText, toJson, xmlZipKeys } from "./util";

export type { InputDataType } from "./input-normalizer";

export const PatchType = {
    /**
     * Replaces the whole placeholder paragraph with block-level children
     * (paragraphs, tables). Use this when the patch content is one or more
     * blocks that should stand on their own.
     */
    BLOCK: "file",
    /**
     * Replaces the placeholder text in place, keeping its surrounding
     * paragraph. Use this when the patch content is inline runs that flow
     * within existing text.
     */
    INLINE: "paragraph",
    /**
     * @deprecated Renamed to {@link PatchType.BLOCK} for clarity — same value
     * and behavior. `DOCUMENT` will be removed in a future major version.
     */
    DOCUMENT: "file",
    /**
     * @deprecated Renamed to {@link PatchType.INLINE} for clarity — same value
     * and behavior. `PARAGRAPH` will be removed in a future major version.
     */
    PARAGRAPH: "paragraph",
} as const;

type InlinePatch = {
    readonly type: typeof PatchType.INLINE;
    readonly children: readonly ParagraphChild[];
};

type BlockPatch = {
    readonly type: typeof PatchType.BLOCK;
    readonly children: readonly FileChild[];
};

export type IPatch = InlinePatch | BlockPatch;

export type PatchDocumentOutputType = OutputType;

export type PatchDocumentOptions<T extends PatchDocumentOutputType = PatchDocumentOutputType> = {
    readonly outputType: T;
    readonly data: InputDataType;
    readonly patches: Readonly<Record<string, IPatch>>;
    readonly keepOriginalStyles?: boolean;
    /**
     * What to do when a configured patch names a placeholder that does not
     * appear anywhere in the template.
     *
     * - `"throw"` (default): raise {@link TokenNotFoundError}, preserving the
     *   historical behavior.
     * - `"skip"`: silently ignore patches whose token is absent, so a single
     *   patch map can target templates that only contain some of its tokens.
     */
    readonly onMissingToken?: "throw" | "skip";
    readonly placeholderDelimiters?: Readonly<{
        readonly start: string;
        readonly end: string;
    }>;
    readonly recursive?: boolean;
    readonly numbering?: INumberingOptions;
};

const formatter = new Formatter();

const IMAGE_RELATIONSHIP_TYPE =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image";
const HYPERLINK_RELATIONSHIP_TYPE =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink";
const NUMBERING_RELATIONSHIP_TYPE =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering";

const relationshipKeyFor = (partKey: string): string =>
    `word/_rels/${partKey.split("/").pop()}.rels`;

const PATCHABLE_ROOT_NAMES: ReadonlySet<string> = new Set([
    "w:document",
    "w:hdr",
    "w:ftr",
    "w:footnotes",
    "w:endnotes",
    "w:comments",
]);

export const patchDocument = async <T extends PatchDocumentOutputType = PatchDocumentOutputType>({
    outputType,
    data,
    patches,
    keepOriginalStyles,
    onMissingToken = "throw",
    placeholderDelimiters = { start: "{{", end: "}}" } as const,
    /**
     * Search for occurrences over patched document
     */
    recursive = true,
    numbering,
}: PatchDocumentOptions<T>): Promise<OutputByType[T]> => {
    if (!placeholderDelimiters.start.trim() || !placeholderDelimiters.end.trim()) {
        throw new Error("Both start and end delimiters must be non-empty strings.");
    }

    const zipContent = await loadZip(data);
    const patchEntries = Object.entries(patches).map(([key, patch]) => ({
        key,
        patch,
        text: `${placeholderDelimiters.start}${key}${placeholderDelimiters.end}`,
    }));

    // Keys of the parts that went through patching, i.e. candidates for
    // numbering placeholder resolution below.
    const patchedKeys = new Set<string>();

    // Patch keys whose token was found in at least one part; any patch missing
    // from this set at the end means its token is absent from the document.
    const foundTokens = new Set<string>();

    const map = new Map<string, Element>();
    let hasMedia = false;

    const readXmlPart = async (key: string): Promise<Element | undefined> => {
        const loaded = map.get(key);
        if (loaded !== undefined) {
            return loaded;
        }
        const text = await readZipText(zipContent, key);
        return text === undefined ? undefined : toJson(text);
    };

    const loadXmlPart = async (key: string): Promise<Element | undefined> => {
        const json = await readXmlPart(key);
        if (json !== undefined) {
            map.set(key, json);
        }
        return json;
    };

    // New numbering ids must not collide with the template's existing ones,
    // so all generated ids start above the maxima found in numbering.xml.
    const existingNumberingText = await readZipText(zipContent, "word/numbering.xml");
    const existingNumberingJson =
        existingNumberingText === undefined ? undefined : toJson(existingNumberingText);
    const numberingIdOffsets = getMaxNumberingIds(existingNumberingJson);

    const media = new Media();
    const numberingRegistry = new Numbering(numbering ?? { config: [] }, numberingIdOffsets);
    const usedNumberingReferences = new Set<string>();
    const candidatePartKeys = xmlZipKeys(zipContent).filter(
        (key) => key.startsWith("word/") && !key.endsWith(".xml.rels"),
    );

    // Drawing and bookmark ids are package-wide. Scan text parts sequentially
    // before rendering so inserted content cannot collide with a later part,
    // without retaining all inflated parts at once.
    let renderIdOffsets = { drawing: 0, bookmark: 0 };
    for (const key of candidatePartKeys) {
        const text = await readZipText(zipContent, key);
        if (text !== undefined) {
            const partOffsets = getMaxRenderIds([text]);
            renderIdOffsets = {
                drawing: Math.max(renderIdOffsets.drawing, partOffsets.drawing),
                bookmark: Math.max(renderIdOffsets.bookmark, partOffsets.bookmark),
            };
        }
    }
    let drawingId = renderIdOffsets.drawing;
    let bookmarkId = renderIdOffsets.bookmark;
    const ids: IRenderIdService = {
        nextDrawingId: () => ++drawingId,
        nextBookmarkId: () => ++bookmarkId,
    };

    // Only XML can contain patch tokens. Inflate one XML part at a time and
    // leave every binary part in JSZip's lazy representation until output.
    for (const key of candidatePartKeys) {
        const text = await readZipText(zipContent, key);
        if (text === undefined) {
            continue;
        }

        const json = toJson(text);
        const root = json.elements?.find(
            (i) => i.type === "element" && PATCHABLE_ROOT_NAMES.has(i.name ?? ""),
        );
        if (root === undefined) {
            continue;
        }

        // The part's relationships are loaded before its first replacement and
        // written back only once a patch adds to them.
        const relationshipKey = relationshipKeyFor(key);
        let partRelationships: Element | undefined;
        const relationships = (): Element => {
            map.set(relationshipKey, partRelationships!);
            return partRelationships!;
        };
        const resolveHyperlink = (target: string): string => {
            const id = uniqueId();
            appendRelationship(
                relationships(),
                id,
                HYPERLINK_RELATIONSHIP_TYPE,
                target,
                TargetModeType.EXTERNAL,
            );
            return id;
        };
        const context: IContext = {
            session: createRenderSession({
                media,
                numbering: {
                    resolve: (reference, instance) => {
                        usedNumberingReferences.add(reference);
                        return numberingRegistry.getConcreteNumberingId(reference, instance);
                    },
                },
                relationships: {
                    resolveHyperlink: (target) => `rId${resolveHyperlink(target)}`,
                    resolveImage: (fileName) => {
                        hasMedia = true;
                        return getOrAppendRelationship(
                            relationships(),
                            IMAGE_RELATIONSHIP_TYPE,
                            `media/${fileName}`,
                        );
                    },
                },
                ids,
            }),
            stack: [],
        };
        // Index every configured token in one traversal. Paragraph patches
        // refresh only the paragraphs they mutate; document patches rebuild
        // after their reverse-order splice because sibling paths can shift.
        const tokenIndex = new TextLocationIndex(
            json,
            patchEntries.map(({ text: token }) => token),
        );
        let didPatchPart = false;

        for (const { key: patchKey, patch: patchValue, text: patchText } of patchEntries) {
            let previousOccurrenceCount = Number.POSITIVE_INFINITY;
            while (true) {
                const renderedParagraphs = tokenIndex.locations(patchText);
                if (renderedParagraphs.length === 0) {
                    break;
                }
                partRelationships ??=
                    (await readXmlPart(relationshipKey)) ?? createRelationshipFile();
                // Inline content has no enclosing Paragraph to resolve its
                // external hyperlinks, so resolve them here.
                const renderedPatch: IPatch =
                    patchValue.type === PatchType.BLOCK
                        ? patchValue
                        : {
                              type: PatchType.INLINE,
                              children: patchValue.children.map((element) =>
                                  element instanceof ExternalHyperlink
                                      ? new ConcreteHyperlink(
                                            element.options.children,
                                            resolveHyperlink(element.options.link),
                                        )
                                      : element,
                              ),
                          };
                const { didFindOccurrence, occurrenceCount } = replacer({
                    json,
                    patch: renderedPatch,
                    patchText,
                    context,
                    keepOriginalStyles,
                    renderedParagraphs,
                });
                if (didFindOccurrence) {
                    didPatchPart = true;
                    foundTokens.add(patchKey);
                }
                if (patchValue.type === PatchType.BLOCK) {
                    tokenIndex.rebuild();
                } else {
                    tokenIndex.refresh(
                        renderedParagraphs.map(({ pathToParagraph }) => pathToParagraph),
                    );
                }
                if (!recursive || !didFindOccurrence) {
                    break;
                }
                // Replacing occurrences must reduce their count; a stable
                // or growing count means the patch content re-introduces
                // its own placeholder and the loop would never terminate.
                if (occurrenceCount >= previousOccurrenceCount) {
                    throw new Error(
                        `Recursive patch "${patchKey}" does not converge: its content contains its own placeholder "${patchText}".`,
                    );
                }
                previousOccurrenceCount = occurrenceCount;
            }
        }

        if (!didPatchPart) {
            // A numbering placeholder left by an earlier patch run must still
            // be resolved (or rejected) even when nothing patches this part.
            if (LEFTOVER_NUM_ID_PLACEHOLDER.test(text)) {
                patchedKeys.add(key);
                map.set(key, json);
            }
            continue;
        }

        // Patched-in elements may use namespaces the part never declared.
        root.attributes = root.attributes ?? {};
        for (const ns of ["mc", "wp", "r", "w15", "m"] as const) {
            root.attributes[`xmlns:${ns}`] = DocumentAttributeNamespaces[ns];
        }
        root.attributes["mc:Ignorable"] = `${root.attributes["mc:Ignorable"] ?? ""} w15`.trim();

        patchedKeys.add(key);
        map.set(key, json);
    }

    if (onMissingToken === "throw") {
        const missingToken = Object.keys(patches).find((patchKey) => !foundTokens.has(patchKey));
        if (missingToken !== undefined) {
            throw new TokenNotFoundError(missingToken);
        }
    }

    if (hasMedia) {
        const contentTypesJson = await loadXmlPart("[Content_Types].xml");

        if (!contentTypesJson) {
            throw new Error("Could not find content types file");
        }

        appendContentType(contentTypesJson, "image/png", "png");
        appendContentType(contentTypesJson, "image/jpeg", "jpeg");
        appendContentType(contentTypesJson, "image/jpeg", "jpg");
        appendContentType(contentTypesJson, "image/bmp", "bmp");
        appendContentType(contentTypesJson, "image/gif", "gif");
        appendContentType(contentTypesJson, "image/svg+xml", "svg");
    }

    // Patch content gets concrete numbering ids while it renders; only
    // placeholders left by earlier patch runs remain to be resolved here.
    const unresolvedNumberingPlaceholders = new Set<string>();
    for (const key of patchedKeys) {
        resolveNumIdPlaceholders(map.get(key)!, (reference, instance) => {
            if (numberingRegistry.getAbstractNumbering(reference) === undefined) {
                return undefined;
            }
            usedNumberingReferences.add(reference);
            return numberingRegistry.getConcreteNumberingId(reference, instance);
        }).forEach((placeholder) => unresolvedNumberingPlaceholders.add(placeholder));
    }
    // An unconfigured reference would leave its placeholder as the w:numId
    // value, which Word reports as corrupt.
    if (unresolvedNumberingPlaceholders.size > 0) {
        throw new Error(
            `Could not resolve numbering reference(s) ${[...unresolvedNumberingPlaceholders].join(
                ", ",
            )}. Every numbering reference used by a patch must be configured via the "numbering" option of patchDocument.`,
        );
    }

    // The built-in "default-bullet-numbering" is only emitted when a patched
    // part references it (i.e. a patch contains a bullet paragraph);
    // unconditionally merging it into an existing template would add entries
    // nothing references.
    const newConcreteNumberings = numberingRegistry.ConcreteNumbering.filter((concrete) =>
        usedNumberingReferences.has(concrete.reference),
    );
    const newAbstractNumberings = [...usedNumberingReferences]
        .map((reference) => numberingRegistry.getAbstractNumbering(reference))
        .filter(
            (abstractNumbering): abstractNumbering is AbstractNumbering =>
                abstractNumbering !== undefined,
        );

    if (newConcreteNumberings.length > 0 || newAbstractNumberings.length > 0) {
        const numberingContext: IContext = {
            session: createRenderSession({
                numbering: {
                    resolve: (reference, instance) =>
                        numberingRegistry.getConcreteNumberingId(reference, instance),
                },
                ids,
            }),
            stack: [],
        };
        if (existingNumberingJson) {
            map.set("word/numbering.xml", existingNumberingJson);
            mergeNumberingPart(
                existingNumberingJson,
                newAbstractNumberings,
                newConcreteNumberings,
                numberingContext,
            );
        } else {
            const numberingXml = xml(
                formatter.format(numberingRegistry as XmlComponent, numberingContext),
                {
                    declaration: {
                        standalone: "yes",
                        encoding: "UTF-8",
                    },
                },
            );

            map.set("word/numbering.xml", toJson(numberingXml));

            const contentTypesJson = await loadXmlPart("[Content_Types].xml");
            if (!contentTypesJson) {
                throw new Error("Could not find content types file");
            }
            appendOverrideContentType(
                contentTypesJson,
                "/word/numbering.xml",
                "application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml",
            );

            const relationshipKey = relationshipKeyFor("word/document.xml");
            const relationshipsJson =
                (await loadXmlPart(relationshipKey)) ?? createRelationshipFile();
            map.set(relationshipKey, relationshipsJson);

            const hasNumberingRelationship = getFirstLevelElements(
                relationshipsJson,
                "Relationships",
            ).some((el) => el.attributes?.Type === NUMBERING_RELATIONSHIP_TYPE);
            if (!hasNumberingRelationship) {
                appendRelationship(
                    relationshipsJson,
                    getNextRelationshipIndex(relationshipsJson),
                    NUMBERING_RELATIONSHIP_TYPE,
                    "numbering.xml",
                );
            }
        }
    }

    for (const [key, value] of map) {
        const output = toXml(value);

        zipContent.file(key, output);
    }

    for (const { data: stream, fileName } of media.Array) {
        zipContent.file(
            `word/media/${fileName}`,
            stream instanceof ArrayBuffer ? new Uint8Array(stream) : stream,
        );
    }

    return zipContent.generateAsync({
        type: outputType,
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        compression: "DEFLATE",
    });
};

const toXml = (jsonObj: Element): string => {
    const output = js2xml(jsonObj, {
        attributeValueFn: (str) =>
            String(str)
                .replace(/&(?!amp;|lt;|gt;|quot;|apos;)/g, "&amp;")
                .replace(/</g, "&lt;")
                .replace(/>/g, "&gt;")
                .replace(/"/g, "&quot;")
                .replace(/'/g, "&apos;"), // cspell:words apos
    });
    return output;
};

const LEFTOVER_NUM_ID_PLACEHOLDER = /<w:numId\b[^>]*\bw:val=(["'])\{[^"']+-\d+\}\1/;

/**
 * Replaces each `{reference-instance}` w:numId placeholder with the id from
 * `resolve`, and returns the placeholders it could not resolve.
 */
const resolveNumIdPlaceholders = (
    element: Element,
    resolve: (reference: string, instance: number) => number | undefined,
    unresolved: string[] = [],
): readonly string[] => {
    if (element.name === "w:numId") {
        const value = element.attributes?.["w:val"];
        const match = typeof value === "string" ? /^\{(.+)-(\d+)\}$/.exec(value) : null;
        if (match) {
            const id = resolve(match[1], Number(match[2]));
            if (id === undefined) {
                unresolved.push(match[0]);
            } else {
                element.attributes!["w:val"] = String(id);
            }
        }
    }
    for (const child of element.elements ?? []) {
        resolveNumIdPlaceholders(child, resolve, unresolved);
    }
    return unresolved;
};

const getMaxNumberingIds = (
    numberingJson: Element | undefined,
): { readonly abstractNum: number; readonly num: number } => {
    const rootElements =
        numberingJson?.elements?.find((el) => el.name === "w:numbering")?.elements ?? [];

    let maxAbstractNumId = 0;
    let maxNumId = 0;
    for (const element of rootElements) {
        if (element.type !== "element") {
            continue;
        }
        if (element.name === "w:abstractNum") {
            maxAbstractNumId = Math.max(
                maxAbstractNumId,
                parseInt(String(element.attributes?.["w:abstractNumId"] ?? ""), 10) || 0,
            );
        } else if (element.name === "w:num") {
            maxNumId = Math.max(
                maxNumId,
                parseInt(String(element.attributes?.["w:numId"] ?? ""), 10) || 0,
            );
        }
    }

    return { abstractNum: maxAbstractNumId, num: maxNumId };
};

const getMaxRenderIds = (
    xmlParts: readonly string[],
): { readonly drawing: number; readonly bookmark: number } => {
    let drawing = 0;
    let bookmark = 0;

    for (const xmlPart of xmlParts) {
        for (const match of xmlPart.matchAll(/<wp:docPr\b[^>]*\bid=["'](\d+)["']/g)) {
            drawing = Math.max(drawing, Number(match[1]));
        }
        for (const match of xmlPart.matchAll(/<w:bookmarkStart\b[^>]*\bw:id=["'](\d+)["']/g)) {
            bookmark = Math.max(bookmark, Number(match[1]));
        }
    }

    return { drawing, bookmark };
};

const mergeNumberingPart = (
    numberingJson: Element,
    abstractNumberings: readonly AbstractNumbering[],
    concreteNumberings: readonly XmlComponent[],
    context: IContext,
): void => {
    const rootElement = numberingJson.elements?.find((el) => el.name === "w:numbering");

    if (!rootElement) {
        throw new Error("Could not find w:numbering element in existing numbering file");
    }

    // The new w:abstractNum elements carry a w15 attribute, which the
    // template's numbering part may not declare.

    rootElement.attributes = rootElement.attributes ?? {};
    for (const ns of ["mc", "w15"] as const) {
        rootElement.attributes[`xmlns:${ns}`] =
            rootElement.attributes[`xmlns:${ns}`] ?? DocumentAttributeNamespaces[ns];
    }
    const ignorable = String(rootElement.attributes["mc:Ignorable"] ?? "");
    if (!ignorable.split(/\s+/).includes("w15")) {
        rootElement.attributes["mc:Ignorable"] = `${ignorable} w15`.trim();
    }
    rootElement.elements = rootElement.elements ?? [];

    const rootChildren = rootElement.elements;

    const toElement = (component: XmlComponent): Element =>
        toJson(xml(formatter.format(component, context))).elements![0];

    // CT_Numbering is a sequence: w:abstractNum entries must precede w:num
    // entries, and w:numIdMacAtCleanup must stay last.
    const lastAbstractNumIndex = rootChildren.reduce(
        (acc, el, index) => (el.name === "w:abstractNum" ? index : acc),
        -1,
    );
    const firstNumIndex = rootChildren.findIndex((el) => el.name === "w:num");
    const abstractNumInsertIndex =
        lastAbstractNumIndex >= 0
            ? lastAbstractNumIndex + 1
            : firstNumIndex >= 0
              ? firstNumIndex
              : rootChildren.length;

    rootChildren.splice(abstractNumInsertIndex, 0, ...abstractNumberings.map(toElement));

    const numIdMacAtCleanupIndex = rootChildren.findIndex(
        (el) => el.name === "w:numIdMacAtCleanup",
    );
    const numInsertIndex =
        numIdMacAtCleanupIndex >= 0 ? numIdMacAtCleanupIndex : rootChildren.length;

    rootChildren.splice(numInsertIndex, 0, ...concreteNumberings.map(toElement));
};

const createRelationshipFile = (): Element => ({
    declaration: {
        attributes: {
            version: "1.0",
            encoding: "UTF-8",
            standalone: "yes",
        },
    },
    elements: [
        {
            type: "element",
            name: "Relationships",
            attributes: {
                xmlns: "http://schemas.openxmlformats.org/package/2006/relationships",
            },
            elements: [],
        },
    ],
});
