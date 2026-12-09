jest.mock('../db/connection',()=>({pool:{query:jest.fn(),connect:jest.fn()}}));
import {isShepherdTaskPatch,pointAuthorizationTarget} from '../middleware/sharedAuthorization';

describe('canonical bounded Shepherd PATCH classifier',()=>{
 test.each([{autoStart:false},{autoStart:true},{executionProfile:{},autoStart:true},{effort:'high'},{model:'gpt-5'},{roleProfiles:{implementer:{effort:'high'}}},{roleProfiles:{implementer:{model:'gpt-5',effort:'max'}}},{executionProfile:{serviceId:'fixture',descriptorVersion:1,options:{}}},{executionProfile:{},executionWarrantId:null},{executionProfile:{serviceId:'fixture',options:{}},roleGrantExpiresAt:'2027-01-01T00:00:00Z'}])('admits bounded Shepherd arm/park/effort/profile shape %j',body=>{
  expect(isShepherdTaskPatch(body)).toBe(true);expect(pointAuthorizationTarget('PATCH','/TASKS/fixture/',body)).toEqual({type:'task',identifier:'fixture',action:'write',alternativeAction:'shepherd'});
 });
 test.each([null,undefined,[],{},Object.create(null),{autoStart:'false'},{autoStart:0},{autoStart:false,title:'Changed'},{autoStart:false,status:'archived'},{executionProfile:null},{executionProfile:[]},{executionProfile:{},title:'Changed'},{executionProfile:{},executionServiceId:'id'},{executionWarrantId:'id'},{roleGrantExpiresAt:'unlimited'},{executionProfile:null,roleGrantExpiresAt:'unlimited'},{executionProfile:{},roleGrantExpiresAt:'unlimited',title:'Changed'},{roleProfiles:{shepherd:{serviceId:'fixture'}}},{roleProfiles:{verifier:{effort:'high'}}},{roleProfiles:{implementer:{serviceId:'fixture'}}},{roleProfiles:{implementer:{effort:'high',unitRef:'build'}}},{roleProfiles:{implementer:{options:{}}}},{roleProfiles:{implementer:{}}},{roleProfiles:{implementer:{effort:'high'},verifier:{effort:'high'}}},{roleProfiles:{implementer:{effort:'high'}},executionWarrantId:'id'},{roleProfiles:null},{roleProfiles:[]}])('refuses a mixed, retired or unrelated body %j',body=>{
  expect(isShepherdTaskPatch(body)).toBe(false);expect(pointAuthorizationTarget('PATCH','/tasks/fixture',body)?.alternativeAction).toBeUndefined();
 });
 test.each([['POST','/tasks/fixture'],['GET','/tasks/fixture'],['PATCH','/projects/fixture'],['PATCH','/tasks/fixture/subtasks/1/status'],['PATCH','/tasks/batch']])('does not add a Shepherd arm to %s %s',(method,path)=>{
  expect(pointAuthorizationTarget(method,path,{autoStart:false})?.alternativeAction).toBeUndefined();
 });
});
