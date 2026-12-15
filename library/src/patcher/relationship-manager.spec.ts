import { describe, expect, it } from "vitest";

import { TargetModeType } from "@file/relationships/relationship/relationship";

import {
    appendRelationship,
    getNextRelationshipIndex,
    getOrAppendRelationship,
} from "./relationship-manager";

describe("relationship-manager", () => {
    describe("getNextRelationshipIndex", () => {
        it("should get next relationship index", () => {
            const output = getNextRelationshipIndex({
                elements: [
                    {
                        type: "element",
                        name: "Relationships",
                        elements: [
                            { type: "element", attributes: { Id: "rId1" }, name: "Relationship" },
                            { type: "element", attributes: { Id: "rId1" }, name: "Relationship" },
                        ],
                    },
                ],
            });
            expect(output).to.deep.equal(2);
        });

        it("should work with an empty relationship Id", () => {
            const output = getNextRelationshipIndex({
                elements: [
                    {
                        type: "element",
                        name: "Relationships",
                        elements: [{ type: "element", name: "Relationship" }],
                    },
                ],
            });
            expect(output).to.deep.equal(1);
        });

        it("should work with no relationships", () => {
            const output = getNextRelationshipIndex({
                elements: [
                    {
                        type: "element",
                        name: "Relationships",
                        elements: [],
                    },
                ],
            });
            expect(output).to.deep.equal(1);
        });
    });

    describe("appendRelationship", () => {
        it("should append a relationship", () => {
            const output = appendRelationship(
                {
                    elements: [
                        {
                            type: "element",
                            name: "Relationships",
                            elements: [
                                {
                                    type: "element",
                                    attributes: { Id: "rId1" },
                                    name: "Relationship",
                                },
                                {
                                    type: "element",
                                    attributes: { Id: "rId1" },
                                    name: "Relationship",
                                },
                            ],
                        },
                    ],
                },
                1,
                "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image",
                "test",
                TargetModeType.EXTERNAL,
            );
            expect(output).to.deep.equal([
                { type: "element", attributes: { Id: "rId1" }, name: "Relationship" },
                { type: "element", attributes: { Id: "rId1" }, name: "Relationship" },
                {
                    attributes: {
                        Id: "rId1",
                        Type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image",
                        TargetMode: TargetModeType.EXTERNAL,
                        Target: "test",
                    },
                    name: "Relationship",
                    type: "element",
                },
            ]);
        });
    });

    describe("getOrAppendRelationship", () => {
        const IMAGE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image";
        const relationshipsWith = (...attributes: Record<string, string>[]) => ({
            elements: [
                {
                    type: "element",
                    name: "Relationships",
                    elements: attributes.map((a) => ({
                        type: "element",
                        name: "Relationship",
                        attributes: a,
                    })),
                },
            ],
        });

        it("should reuse an existing internal relationship to the same target", () => {
            const relationships = relationshipsWith({
                Id: "rId7",
                Type: IMAGE,
                Target: "media/a.png",
            });
            expect(getOrAppendRelationship(relationships, IMAGE, "media/a.png")).to.equal("rId7");
            expect(relationships.elements[0].elements).toHaveLength(1);
        });

        it("should append after the highest id when the target is new or only external", () => {
            const relationships = relationshipsWith(
                { Id: "rId3", Type: IMAGE, Target: "media/a.png", TargetMode: "External" },
                { Id: "rId9", Type: IMAGE, Target: "media/b.png" },
            );
            expect(getOrAppendRelationship(relationships, IMAGE, "media/a.png")).to.equal("rId10");
            expect(getOrAppendRelationship(relationships, IMAGE, "media/a.png")).to.equal("rId10");
            expect(relationships.elements[0].elements).toHaveLength(3);
        });
    });
});
