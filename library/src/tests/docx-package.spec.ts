import JSZip from "jszip";
import { describe, expect, it } from "vitest";

import { DocxPackage } from "./docx-package";

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

const packageWithBody = async (body: string): Promise<DocxPackage> => {
    const zip = new JSZip();
    zip.file(
        "[Content_Types].xml",
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
            <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
            <Default Extension="xml" ContentType="application/xml"/>
        </Types>`,
    );
    zip.file(
        "_rels/.rels",
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
            <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
        </Relationships>`,
    );
    zip.file(
        "word/document.xml",
        `<w:document xmlns:w="${W_NS}"><w:body>${body}</w:body></w:document>`,
    );
    return DocxPackage.open(await zip.generateAsync({ type: "uint8array" }));
};

// The compliance specs only mean something if this oracle rejects bad output.
describe("DocxPackage compliance oracle", () => {
    it("accepts schema-valid WML", async () => {
        const docx = await packageWithBody(
            `<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>bold</w:t></w:r></w:p>`,
        );
        expect(await docx.complianceIssues()).toEqual([]);
    });

    it("reports WML that violates the schema element order", async () => {
        const docx = await packageWithBody(
            `<w:p><w:r><w:t>bold</w:t><w:rPr><w:b/></w:rPr></w:r></w:p>`,
        );
        expect(await docx.schemaErrors()).toEqual(
            expect.arrayContaining([
                expect.stringMatching(/word\/document\.xml.*rPr.*not expected/),
                "word/document.xml fails to validate",
            ]),
        );
    });

    it("ignores Markup Compatibility extensions the template marks ignorable", async () => {
        const docx = await packageWithBody(
            `<w:p xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" mc:Ignorable="w14" w14:paraId="1A2B3C4D"><w:r><w:t>x</w:t></w:r></w:p>`,
        );
        expect(await docx.schemaErrors()).toEqual([]);
    });
});
