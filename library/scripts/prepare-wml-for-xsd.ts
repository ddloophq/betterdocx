import { prepareWmlForXsd } from "../src/tests/prepare-wml-for-xsd";

const [inputPath, outputPath] = process.argv.slice(2);
if (!inputPath || !outputPath) {
    console.error("Usage: bun scripts/prepare-wml-for-xsd.ts <input.xml> <output.xml>");
    process.exit(2);
}

await Bun.write(outputPath, prepareWmlForXsd(await Bun.file(inputPath).text()));
