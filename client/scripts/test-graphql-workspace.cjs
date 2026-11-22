const assert=require('node:assert/strict');
const {test}=require('node:test');
const {parse,Kind}=require('graphql');
const environment=require('./session-test-loader.cjs');
const {graphqlRequest,graphqlExamples,formatGraphql}=environment().load('lib/graphqlWorkspace.ts');
test('all GraphQL examples are executable named operations with variables separate from source text',()=>{
 for(const example of graphqlExamples){const request=graphqlRequest(example.document,JSON.stringify(example.variables),example.operationName);const operation=parse(request.query).definitions.find(node=>node.kind===Kind.OPERATION_DEFINITION);assert.equal(operation.name.value,example.operationName);assert.deepEqual(Object.keys(request.variables),Object.keys(example.variables));}
});
test('invalid syntax, non-object variables and oversized requests fail before network execution',()=>{
 assert.throws(()=>graphqlRequest('query {','{}',''));
 for(const variables of ['null','[]','1','"text"','{broken'])assert.throws(()=>graphqlRequest('{__typename}',variables,''));
 assert.throws(()=>graphqlRequest('{__typename}',JSON.stringify({extra:'x'.repeat(100000)}),''),/limit/);
});
test('formatting keeps a GraphQL operation executable without changing its variable names',()=>{
 const formatted=formatGraphql('query Named($id:ID!){migrationStatus(id:$id){id state}}');assert.equal(parse(formatted).definitions[0].name.value,'Named');assert.ok(formatted.includes('$id'));assert.ok(formatted.includes('\n'));
});

test('every sample validates against the gateway schema shipped with the application',()=>{
 const fs=require('node:fs');const path=require('node:path');const {buildSchema,validate}=require('graphql');
 const source=fs.readFileSync(path.resolve(__dirname,'../../migration-gateway/src/graphql/schema.ts'),'utf8');
 const schema=buildSchema(source.match(/export const graphqlSchemaSource = \x60([\s\S]*?)\x60;/)[1]);
 for(const example of graphqlExamples)assert.deepEqual(validate(schema,parse(example.document)).map(error=>error.message),[],example.id);
});
