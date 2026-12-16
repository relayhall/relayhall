import { toolByName } from '../mcp/registry';
import * as rest from '../mcp/rest';
afterEach(()=>jest.restoreAllMocks());
test('MCP search forwards hard dimensions through canonical REST and renders partial coverage first',async()=>{
 const mock=jest.spyOn(rest,'board').mockResolvedValue({coverage:{consulted:['id'],answered:['id'],timedOut:[],unavailable:[],refusedBySource:[],refusedByPolicy:[],skipped:[],partialSources:[{id:'id',reasons:['deadline'],deadlineFired:'caller_deadline'}],truncatedResults:[],invalidResults:[]},groups:[{sourceId:'id',sourceSlug:'notes',results:[]}],auditRef:'audit'});
 const tool=toolByName('relayhall_knowledge_source_search')!;
 expect(tool.plane).toBe('work');
 const result=await tool.handler({q:'test',categories:['relaybrain:note'],kinds:['docs']},{authorization:'Bearer fixture',toolName:tool.name});
 expect(mock).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({path:'/knowledge-queries',body:{protocol_version:2,q:'test',categories:['relaybrain:note'],kinds:['docs']}}));
 expect(result.indexOf('partialSources')).toBeLessThan(result.indexOf('# Results'));
 expect(result).toContain('caller_deadline');
 expect(result).toContain('No results returned from this incomplete source.');
 expect(result).not.toContain('no matching authorized results');
 expect(result).toContain('Repeat the search with the same filters');
});
test('MCP suggests a literal Board-only query only for an incomplete empty search with a complete Board leg',async()=>{
 const board='a1111111-1111-4111-8111-111111111111';
 const other='b2222222-2222-4222-8222-222222222222';
 const tool=toolByName('relayhall_knowledge_source_search')!;
 const mock=jest.spyOn(rest,'board');
 const base={consulted:[board,other],answered:[board],timedOut:[other],unavailable:[],refusedBySource:[],refusedByPolicy:[],
  skipped:[],truncatedResults:[],invalidResults:[]};
 const groups=[{sourceId:board,sourceSlug:'board',results:[]}];
 mock.mockResolvedValue({coverage:base,groups,auditRef:'audit'});
 const subject={authorization:'Bearer fixture',toolName:tool.name};
 const result=await tool.handler({q:'synthetic multiword question'},subject);
 expect(result).toContain('RelayHall Board matches literal text');
 expect(result).toContain(JSON.stringify([board]));
 expect(result).not.toContain('synthetic multiword question');
 expect(mock).toHaveBeenCalledTimes(1);
 expect(await tool.handler({q:'synthetic'},subject)).not.toContain('matches literal text');
 for(const coverage of [
  {...base,answered:[board,other],timedOut:[]},
  {...base,partialSources:[{id:board,reasons:['deadline']}]},
  {...base,consulted:[other],answered:[]},
 ]){
  mock.mockResolvedValue({coverage,groups,auditRef:'audit'});
  expect(await tool.handler({q:'synthetic multiword question'},subject)).not.toContain('matches literal text');
 }
});
// Card 40e0e542 (owner ruling E127 (5)): the agent's explicit opt-in is one body key on the
// canonical REST call, nothing else, and every rendered answer says what was searched.
test('MCP search forwards includeArchive as one REST body key and the answer states the scope searched',async()=>{
 const coverage=(included:boolean)=>({consulted:['id'],answered:['id'],timedOut:[],unavailable:[],refusedBySource:[],refusedByPolicy:[],skipped:[],truncatedResults:[],invalidResults:[],searchedCategories:[{id:'id',categories:included?'all':['relaybrain:note']}],archive:{included,declaredBy:['id']}});
 const tool=toolByName('relayhall_knowledge_source_search')!;
 const schema=tool.inputSchema as {properties:Record<string,{type?:string}>;additionalProperties:boolean};
 expect(schema.properties.includeArchive.type).toBe('boolean');expect(schema.additionalProperties).toBe(false);
 let mock=jest.spyOn(rest,'board').mockResolvedValue({coverage:coverage(true),groups:[],auditRef:'audit'});
 const included=await tool.handler({q:'test',includeArchive:true},{authorization:'Bearer fixture',toolName:tool.name});
 expect(mock).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({path:'/knowledge-queries',body:{protocol_version:2,q:'test',includeArchive:true}}));
 expect(included).toContain('Searched: current knowledge and the archive (includeArchive: true).');
 mock.mockRestore();
 mock=jest.spyOn(rest,'board').mockResolvedValue({coverage:coverage(false),groups:[],auditRef:'audit'});
 const byDefault=await tool.handler({q:'test'},{authorization:'Bearer fixture',toolName:tool.name});
 expect(mock).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({body:{protocol_version:2,q:'test'}}));
 expect(byDefault).toContain('Searched: current knowledge; archive excluded (pass includeArchive: true).');
 expect(byDefault.indexOf('Searched:')).toBeLessThan(byDefault.indexOf('# Results'));
});
test('MCP GET forwards sealed continuation without changing or disclosing raw references',async()=>{
 const mock=jest.spyOn(rest,'board').mockResolvedValue({content_base64:'AA==',status:'content'});
 const tool=toolByName('relayhall_knowledge_source_get')!;
 await tool.handler({handle:'sealed.key',continuation:'page.key'},{authorization:'Bearer fixture',toolName:tool.name});
 expect(mock).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({path:'/knowledge-contents',query:{handle:'sealed.key',continuation:'page.key'}}));
});

test('MCP refusal retains a valid audit reference without rendering arbitrary reference text',async()=>{
 const {errorFromRest}=await import('../mcp/shape');
 const auditRef='ka_'+'a'.repeat(32);
 expect(errorFromRest('relayhall_knowledge_source_search',422,{code:'SOURCE_SELECTION_TOO_BROAD',message:'Narrow the selection.',auditRef}).message).toContain('Audit reference: '+auditRef);
 expect(errorFromRest('relayhall_knowledge_source_search',422,{message:'Narrow the selection.',auditRef:'arbitrary-private-text'}).message).not.toContain('arbitrary-private-text');
});

test('MCP surfaces source_deadline vs caller_deadline boundary diagnostics and scoped retry for mixed partial coverage',async()=>{
 const board='a1111111-1111-4111-8111-111111111111';
 const relaybrain='b2222222-2222-4222-8222-222222222222';
 const tool=toolByName('relayhall_knowledge_source_search')!;
 const mock=jest.spyOn(rest,'board').mockResolvedValue({
  coverage:{
   consulted:[board,relaybrain],answered:[board,relaybrain],timedOut:[],unavailable:[],
   refusedBySource:[],refusedByPolicy:[],skipped:[],
   partialSources:[{id:relaybrain,reasons:['deadline'],deadlineFired:'source_deadline'}],
   truncatedResults:[],invalidResults:[],
  },
  groups:[
   {sourceId:board,sourceSlug:'board',results:[{handle:'kh.board',title:'Board hit',snippet:'Fast match',contentKind:'docs',compartment:'reports',score:0.9}]},
   {sourceId:relaybrain,sourceSlug:'relaybrain',results:[]},
  ],
  auditRef:'ka_'+'b'.repeat(32),
 });
 const rendered=await tool.handler({q:'cold semantic query'},{authorization:'Bearer fixture',toolName:tool.name});
 expect(rendered).toContain('Boundary timing: source '+relaybrain+' reported partial (deadline) at source cold/internal deadline (source_deadline).');
 expect(rendered).toContain(`Keep the existing filters and set sources to ${JSON.stringify([relaybrain])} to retry only the incomplete source(s) without re-querying complete sources.`);
 expect(rendered).toContain('Board hit');
 expect(rendered).toContain('No results returned from this incomplete source.');

 // Genuine miss / complete coverage or refused coverage never emits retry guidance
 mock.mockResolvedValue({
  coverage:{consulted:[board,relaybrain],answered:[board],timedOut:[],unavailable:[],refusedBySource:[relaybrain],refusedByPolicy:[],skipped:[],truncatedResults:[],invalidResults:[]},
  groups:[{sourceId:board,sourceSlug:'board',results:[]}],
  auditRef:'ka_'+'c'.repeat(32),
 });
 const refused=await tool.handler({q:'restricted query'},{authorization:'Bearer fixture',toolName:tool.name});
 expect(refused).not.toContain('to retry only the incomplete source');
 expect(refused).not.toContain('Repeat the search with the same filters');
});
