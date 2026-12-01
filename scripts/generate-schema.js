const fs = require('fs');
const path = require('path');
const Module = require('module');
const esbuild = require('esbuild');
const { z } = require('zod');

const rootDir = path.resolve(__dirname, '..');
const entryFile = path.join(rootDir, 'src', 'common', 'types.ts');
const outputFile = path.join(rootDir, 'schema.json');

const result = esbuild.buildSync({
  entryPoints: [entryFile],
  bundle: true,
  write: false,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  external: ['zod'],
});

const compiledCode = result.outputFiles[0].text;
const compiledModule = new Module(entryFile, module);
compiledModule.filename = entryFile;
compiledModule.paths = Module._nodeModulePaths(path.dirname(entryFile));
compiledModule._compile(compiledCode, entryFile);

const { SignageConfigSchema } = compiledModule.exports;
const jsonSchema = z.toJSONSchema(SignageConfigSchema, { unrepresentable: 'any' });

const schemaDocument = {
  $id: 'https://raw.githubusercontent.com/mcontartesi/webpage-signage-runner/main/schema.json',
  title: 'Webpage Signage Runner Configuration',
  description: 'Configuration schema for Webpage Signage Runner (config.json)',
  ...jsonSchema,
};

fs.writeFileSync(outputFile, `${JSON.stringify(schemaDocument, null, 2)}\n`, 'utf8');
console.log(`[Schema] Generated ${outputFile}`);
