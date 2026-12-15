import { Element } from "xml-js";

import { RelationshipType, TargetModeType } from "@file/relationships/relationship/relationship";

import { getFirstLevelElements } from "./util";

const getIdFromRelationshipId = (relationshipId: string): number => {
    const output = parseInt(relationshipId.substring(3), 10);
    return isNaN(output) ? 0 : output;
};

export const getNextRelationshipIndex = (relationships: Element): number => {
    const relationshipElements = getFirstLevelElements(relationships, "Relationships");

    return (
        relationshipElements
            .map((e) => getIdFromRelationshipId(e.attributes?.Id?.toString() ?? ""))
            .reduce((acc, curr) => Math.max(acc, curr), 0) + 1
    );
};

/** Returns the id of the internal relationship to `target`, appending one if none exists. */
export const getOrAppendRelationship = (
    relationships: Element,
    type: RelationshipType,
    target: string,
): string => {
    const existing = getFirstLevelElements(relationships, "Relationships").find(
        (e) =>
            e.attributes?.Type === type &&
            e.attributes.Target === target &&
            e.attributes.TargetMode === undefined,
    );
    if (existing !== undefined) {
        return String(existing.attributes!.Id);
    }
    const index = getNextRelationshipIndex(relationships);
    appendRelationship(relationships, index, type, target);
    return `rId${index}`;
};

export const appendRelationship = (
    relationships: Element,
    id: number | string,
    type: RelationshipType,
    target: string,
    targetMode?: (typeof TargetModeType)[keyof typeof TargetModeType],
): readonly Element[] => {
    const relationshipElements = getFirstLevelElements(relationships, "Relationships");

    relationshipElements.push({
        attributes: {
            Id: `rId${id}`,
            Type: type,
            Target: target,
            TargetMode: targetMode,
        },
        name: "Relationship",
        type: "element",
    });

    return relationshipElements;
};
