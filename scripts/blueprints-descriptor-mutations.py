#!/usr/bin/env python3
"""Pinned descriptor semantics: copied-source, exact assertion failure sets."""
import argparse,hashlib,json,os,shutil,subprocess,tempfile
from pathlib import Path
parser=argparse.ArgumentParser();parser.add_argument('--output-dir',type=Path);parser.add_argument('--describe',action='store_true');args=parser.parse_args()
if not args.describe and not args.output_dir:parser.error('--output-dir is required unless --describe is set')
root=Path(__file__).resolve().parents[1];backend=root/'backend'
plan='src/services/BlueprintPlanService.ts';doc='src/utils/blueprintDocument.ts';test='src/__tests__/blueprintDescriptor.test.ts'
# The Role-profile control reddens a test of the plan suite; every suite run is held to its exact count.
plan_test='src/__tests__/blueprintPlan.test.ts';counts={test:20,plan_test:12}
def inventory():
 return {str(p.relative_to(backend)):hashlib.sha256(p.read_bytes()).hexdigest() for p in (backend/'src').rglob('*') if p.is_file()}
original=inventory();env={k:v for k,v in os.environ.items() if not k.startswith(('DB_','PG')) and k not in ['DATABASE_URL','RELAYHALL_TEST_DB_URL']};env.update(DB_HOST='127.0.0.1',DB_PORT='59999',DB_NAME='blueprint_refused',DB_USER='refused',DB_PASSWORD='refused',NODE_ENV='test',FORCE_COLOR='0',NO_COLOR='1')
controls=[
 ('pin-cache-alias',plan,'=> `${id}:${version}`;','=> { void version; return id; };',['preview observations of two immutable pins']),
 ('enum-is-string',plan,"const declared = descriptor.options.find(option => option.key === key);\n          if (declared?.type !== 'string')","const declared = descriptor.options.find(option => option.key === key);\n          if (!declared || !['string','enum'].includes(declared.type))",['descriptor type enum forbids']),
 ('recursive-inserted-text',plan,'options[key] = substituteBlueprintText(value, values);','options[key] = substituteBlueprintText(substituteBlueprintText(value, values), values);',['shared plan uses the resolved pin']),
 # 817ac8f9 and ac3dc7ca spread the Task execution call over several lines (unitRef, unitInputs) and 48339fea added
 # the switch argument: the pin is now the closing line of that one call. The Role-profile call (rpService.version)
 # is a second site; no test of these suites asserts its pin (see the repair record), so it carries no wrong-pin control.
 ('wrong-pin',plan,'}, service.id, service.version, descriptor, { executionChoicesEnforced: await context.executionChoicesEnforced() });','}, service.id, 1, descriptor, { executionChoicesEnforced: await context.executionChoicesEnforced() });',['shared plan uses the resolved pin','preview observations of two immutable pins']),
 # The whole Task execution call is skipped; the voids keep the copy compiling (noUnusedLocals).
 ('canonical-validator-skipped',plan,'executionProfile = normalizeConnectorProfileOptions({\n            options,\n            parameters,\n            ...(workerUnitRef ? { unitRef: workerUnitRef } : {}),\n            ...(Object.keys(validatedUnitInputs).length > 0 ? { unitInputs: validatedUnitInputs } : {}),\n          }, service.id, service.version, descriptor, { executionChoicesEnforced: await context.executionChoicesEnforced() });','void normalizeConnectorProfileOptions; void parameters; void validatedUnitInputs; executionProfile = { serviceId: service.id, descriptorVersion: service.version, options } as any;',['literal non-string options still use canonical','nested Connector parameter strings round-trip']),
 # The second site of the canonical validator: the Role-profile call. Its declared test is in the plan suite.
 ('canonical-validator-skipped-role-profile',plan,'            rpEp = normalizeConnectorProfileOptions(\n              {\n                options: rpOptions,\n                parameters: rpParameters,\n                ...(rpUnitRef ? { unitRef: rpUnitRef } : {}),\n                ...(rpValidatedUnitInputs ? { unitInputs: rpValidatedUnitInputs } : {}),\n              },\n              rpService.id,\n              rpService.version,\n              desc,\n              { role: roleKey as UnitRole, executionChoicesEnforced: await context.executionChoicesEnforced() },\n            );','            void normalizeConnectorProfileOptions; void rpParameters; void desc; rpEp = { serviceId: rpService.id, descriptorVersion: rpService.version, options: rpOptions, ...(rpUnitRef ? { unitRef: rpUnitRef } : {}), ...(rpValidatedUnitInputs ? { unitInputs: rpValidatedUnitInputs } : {}) };',['rejects invalid unitRef or descriptor option on roleProfiles.shepherd with indexed field path'],plan_test),
 ('plain-service-execution',plan,"resolvedDescriptor && resolvedDescriptor.kind !== 'connector'",'false',['plain Services cannot become execution']),
 ('option-field-name',doc,"if (Object.keys(e.options).some(key => /\\{\\{|\\}\\}/.test(key))) fail(ef + '.options', 'Substitution is not allowed in field names');",'/* mutation: field names unvalidated */',['placeholder field names are refused']),
]
for label,file,before,_after,_selectors,*_rest in controls:
 assert (backend/file).read_text().count(before)==1,(label,'anchor')
if args.describe:
 print(json.dumps([{'control':label,'file':'backend/'+file} for label,file,*_ in controls],indent=2))
 raise SystemExit(0)
out=args.output_dir.resolve();out.mkdir(parents=True,exist_ok=False)
receipt={'sourceSha256':original,'controls':[]}
with tempfile.TemporaryDirectory(prefix='rh-blueprint-descriptor-') as tmp:
 copied=Path(tmp)/'backend';shutil.copytree(backend,copied,ignore=shutil.ignore_patterns('node_modules','dist','coverage','.env*','*.log'));(copied/'node_modules').symlink_to((backend/'node_modules').resolve(),target_is_directory=True)
 bases={name:(copied/name).read_bytes() for name in [plan,doc]}
 def run(label,suite=test):
  result=out/(label+'.json')
  with (out/(label+'.log')).open('w') as log:
   process=subprocess.run(['node',str(copied/'node_modules/jest/bin/jest.js'),'--runInBand','--runTestsByPath',suite,'--json','--outputFile='+str(result)],cwd=copied,env=env,stdout=log,stderr=subprocess.STDOUT,timeout=120)
  data=json.loads(result.read_text());assert data['numTotalTests']==counts[suite],label+': compile/import/test count'
  assertions=[a for suite_result in data['testResults'] for a in suite_result['assertionResults']];assert len(assertions)==counts[suite] and all(a['status'] in ['passed','failed'] for a in assertions)
  return process.returncode,sorted(a['fullName'] for a in assertions if a['status']=='failed'),[a['fullName'] for a in assertions]
 code,bad,names=run('baseline');assert code==0 and not bad
 code,bad,plan_names=run('baseline-plan',plan_test);assert code==0 and not bad
 suite_names={test:names,plan_test:plan_names}
 try:
  for label,file,before,after,selectors,*rest in controls:
   suite=rest[0] if rest else test
   s=(copied/file).read_text();assert s.count(before)==1,label+': anchor'
   expected=sorted(name for name in suite_names[suite] if any(selector in name for selector in selectors));assert len(expected)==(2 if label in ['wrong-pin','canonical-validator-skipped'] else 1),label+': selector'
   (copied/file).write_text(s.replace(before,after,1));code,bad,_=run(label,suite)
   row={'name':label,'expected':expected,'actual':bad,'returncode':code,'pass':code!=0 and bad==expected};receipt['controls'].append(row);(out/'receipt.json').write_text(json.dumps(receipt,indent=2));assert row['pass'],label+': unexpected red'
   for name,data in bases.items():(copied/name).write_bytes(data)
   print(label+': exact semantic RED and bytes restored',flush=True)
  code,bad,_=run('restored');assert code==0 and not bad
  code,bad,_=run('restored-plan',plan_test);assert code==0 and not bad
 finally:
  for name,data in bases.items():(copied/name).write_bytes(data)
  receipt['liveSourceUnchanged']=inventory()==original;assert receipt['liveSourceUnchanged']
receipt.update(baseline=20,restored=20,planBaseline=12,planRestored=12,copyRemoved=True);(out/'receipt.json').write_text(json.dumps(receipt,indent=2));print('PASS descriptor20 + plan12 and eight exact semantic controls',flush=True)