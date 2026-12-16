// @vitest-environment jsdom
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
vi.mock('./auth',()=>({authenticatedFetch:vi.fn(async()=>({ok:true,json:async()=>({schemaVersion:'rh.plugin.bridge/1'})}))}));
import {authenticatedFetch} from './auth';
import {attachPluginBridge,attachPluginOpen,notifyPluginSettingsUpdated,PLUGIN_OPEN_TARGETS,trustedPluginMessage} from './pluginBridge';
describe('plugin bridge lifecycle',()=>{
 afterEach(()=>{vi.clearAllMocks();document.body.innerHTML='';vi.useRealTimers();});
 it('validates origin and exact source window',()=>{
  const iframe=document.createElement('iframe');document.body.append(iframe);
  expect(trustedPluginMessage(new MessageEvent('message',{origin:'https://evil.invalid',source:iframe.contentWindow}),iframe)).toBe(false);
  expect(trustedPluginMessage(new MessageEvent('message',{origin:location.origin,source:window}),iframe)).toBe(false);
  expect(trustedPluginMessage(new MessageEvent('message',{origin:location.origin,source:iframe.contentWindow}),iframe)).toBe(true);
 });
 it('shares one poll between sidebar and full view, stops after last unsubscribe',async()=>{
  vi.useFakeTimers();
  const a=document.createElement('iframe'),b=document.createElement('iframe');document.body.append(a,b);
  const stopA=attachPluginBridge(a,'sample','/api'),stopB=attachPluginBridge(b,'sample','/api');
  await vi.advanceTimersByTimeAsync(1);expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  stopA();await vi.advanceTimersByTimeAsync(15000);expect(authenticatedFetch).toHaveBeenCalledTimes(2);
  stopB();await vi.advanceTimersByTimeAsync(30000);expect(authenticatedFetch).toHaveBeenCalledTimes(2);
 });
 it('pauses the bridge poll while the tab is hidden and reads once on return',async()=>{
  let hidden=false;
  Object.defineProperty(document,'hidden',{configurable:true,get:()=>hidden});
  const setHidden=(next:boolean)=>{hidden=next;document.dispatchEvent(new Event('visibilitychange'));};
  try{
   vi.useFakeTimers();
   const frame=document.createElement('iframe');document.body.append(frame);
   const stop=attachPluginBridge(frame,'sample','/api');
   await vi.advanceTimersByTimeAsync(1);expect(authenticatedFetch).toHaveBeenCalledTimes(1);
   setHidden(true);
   await vi.advanceTimersByTimeAsync(15000*4);expect(authenticatedFetch).toHaveBeenCalledTimes(1);
   setHidden(false);
   await vi.advanceTimersByTimeAsync(1);expect(authenticatedFetch).toHaveBeenCalledTimes(2);
   expect(vi.mocked(authenticatedFetch).mock.calls[1][0]).toBe('/api/plugin-host/sample/bridge');
   await vi.advanceTimersByTimeAsync(15000);expect(authenticatedFetch).toHaveBeenCalledTimes(3);
   stop();
   setHidden(true);setHidden(false);
   await vi.advanceTimersByTimeAsync(30000);expect(authenticatedFetch).toHaveBeenCalledTimes(3);
  }finally{Reflect.deleteProperty(document,'hidden');}
 });
 it('re-polls bridge immediately on relayhall:appearance-updated and stops after detach',async()=>{
  vi.useFakeTimers();
  const frame=document.createElement('iframe');document.body.append(frame);
  const stop=attachPluginBridge(frame,'orb','/api');
  await vi.advanceTimersByTimeAsync(1);
  expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  window.dispatchEvent(new CustomEvent('relayhall:appearance-updated'));
  await vi.advanceTimersByTimeAsync(1);
  expect(authenticatedFetch).toHaveBeenCalledTimes(2);
  stop();
  window.dispatchEvent(new CustomEvent('relayhall:appearance-updated'));
  await vi.advanceTimersByTimeAsync(1);
  expect(authenticatedFetch).toHaveBeenCalledTimes(2);
 });
 it('re-polls bridge immediately on notifyPluginSettingsUpdated for the matching plugin even when a poll is already in flight',async()=>{
  vi.useFakeTimers();
  let resolveFirst!: (val: Response) => void;
  const mockedFetch=vi.mocked(authenticatedFetch);
  mockedFetch
   .mockImplementationOnce(()=>new Promise((resolve)=>{resolveFirst=resolve;}) as Promise<Response>)
   .mockResolvedValueOnce({ok:true,json:async()=>({schemaVersion:'rh.plugin.bridge/1',settings:{values:{design:'classic'}}})} as Response);
  const frame=document.createElement('iframe');document.body.append(frame);
  const posted:unknown[]=[];
  Object.defineProperty(frame,'contentWindow',{configurable:true,value:{postMessage:(msg:unknown)=>{posted.push(msg);}}});
  const stop=attachPluginBridge(frame,'relayhall-orb','/api');
  await vi.advanceTimersByTimeAsync(1);
  expect(mockedFetch).toHaveBeenCalledTimes(1);

  // Unrelated plugin event does not trigger a second poll.
  notifyPluginSettingsUpdated('other-plugin');
  // Matching plugin event while first poll is in flight queues an immediate follow-up poll.
  notifyPluginSettingsUpdated('relayhall-orb');
  resolveFirst({ok:true,json:async()=>({schemaVersion:'rh.plugin.bridge/1',settings:{values:{design:'relayhall'}}})} as Response);
  await vi.advanceTimersByTimeAsync(1);
  expect(mockedFetch).toHaveBeenCalledTimes(2);
  expect(posted).toHaveLength(2);
  expect((posted[1] as any).payload.settings.values.design).toBe('classic');
  stop();
 });
});

/**
 * Card 6f981219 (E1432), design C2 with Verifier condition K-A: the ONE host message a widget may send to
 * move the dashboard. Closed targets from a host-side map, the exact shape, the widget's own frame at the
 * board origin, transient user activation required (absent = refused), at most one navigation per
 * activation. No URL is ever taken from the frame.
 */
describe('relayhall-plugin-open (K-A)',()=>{
 type Activation={isActive:boolean;hasBeenActive:boolean};
 const setActivation=(value:Activation|undefined)=>{
  if(value===undefined) Reflect.deleteProperty(navigator,'userActivation');
  else Object.defineProperty(navigator,'userActivation',{configurable:true,value});
 };
 let activation:Activation;
 let navigate:ReturnType<typeof vi.fn>;
 let frame:HTMLIFrameElement;
 let stop:()=>void;
 const open=(data:unknown,init:MessageEventInit={})=>window.dispatchEvent(new MessageEvent('message',
  {origin:location.origin,source:frame.contentWindow,data,...init}));
 const ok=(target:string)=>({type:'relayhall-plugin-open',version:1,target});
 beforeEach(()=>{
  activation={isActive:true,hasBeenActive:true};setActivation(activation);
  frame=document.createElement('iframe');document.body.append(frame);
  navigate=vi.fn();stop=attachPluginOpen(frame,navigate);
 });
 afterEach(()=>{stop();setActivation(undefined);document.body.innerHTML='';vi.useRealTimers();});
 it('the two closed targets resolve from the host-side map, and only they exist',async()=>{
  vi.useFakeTimers();
  expect(PLUGIN_OPEN_TARGETS).toEqual({sessions:'/action-center?tab=sessions',stats:'/stats'});
  expect(Object.isFrozen(PLUGIN_OPEN_TARGETS)).toBe(true);
  open(ok('sessions'));
  expect(navigate).toHaveBeenCalledTimes(1);expect(navigate).toHaveBeenLastCalledWith('/action-center?tab=sessions');
  activation.isActive=false;await vi.advanceTimersByTimeAsync(1000);activation.isActive=true;
  open(ok('stats'));
  expect(navigate).toHaveBeenCalledTimes(2);expect(navigate).toHaveBeenLastCalledWith('/stats');
 });
 it.each([
  ['a path',ok('/stats')],['a full URL',ok('https://evil.invalid/')],['a same-origin URL',ok(location.origin+'/stats')],
  ['a javascript: URL',ok('javascript:alert(1)')],['an unknown target',ok('settings')],['an inherited key',ok('constructor')],
  ['a prototype key',ok('__proto__')],['a toString key',ok('toString')],['a target in another case',ok('Sessions')],
  ['an extra url field',{...ok('sessions'),url:'/admin'}],['an extra key of any name',{...ok('stats'),replace:true}],
  ['version 2',{...ok('sessions'),version:2}],['version as a string',{...ok('sessions'),version:'1'}],
  ['no version',{type:'relayhall-plugin-open',target:'sessions'}],['no target',{type:'relayhall-plugin-open',version:1}],
  ['a target that is not a string',{type:'relayhall-plugin-open',version:1,target:['sessions']}],
  ['another type',{type:'relayhall-plugin-ready',version:1,target:'sessions'}],['null',null],['a string','sessions'],
  ['an array',['relayhall-plugin-open',1,'sessions']],
 ])('refuses %s',(_label,data)=>{
  open(data);
  expect(navigate).not.toHaveBeenCalled();
 });
 it('refuses a message from another origin, another window, or another frame',()=>{
  const other=document.createElement('iframe');document.body.append(other);
  open(ok('sessions'),{origin:'https://evil.invalid'});
  open(ok('sessions'),{source:window});
  open(ok('sessions'),{source:other.contentWindow});
  expect(navigate).not.toHaveBeenCalled();
  open(ok('sessions'));
  expect(navigate).toHaveBeenCalledTimes(1);
 });
 it('refuses without transient user activation',()=>{
  activation.isActive=false;
  open(ok('sessions'));
  expect(navigate).not.toHaveBeenCalled();
 });
 it.each([
  ['absent',undefined],['without isActive',{hasBeenActive:true}],['with a non-boolean isActive',{isActive:'yes',hasBeenActive:true}],
 ])('fails closed when navigator.userActivation is %s',(_label,value)=>{
  setActivation(value as Activation|undefined);
  open(ok('sessions'));
  expect(navigate).not.toHaveBeenCalled();
 });
 it('navigates at most once per activation; a fresh activation after it lapses opens again',async()=>{
  vi.useFakeTimers();
  open(ok('sessions'));open(ok('stats'));open(ok('sessions'));
  expect(navigate).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2000);
  open(ok('stats'));
  expect(navigate).toHaveBeenCalledTimes(1);
  activation.isActive=false;
  await vi.advanceTimersByTimeAsync(1000);
  activation.isActive=true;
  open(ok('stats'));
  expect(navigate).toHaveBeenCalledTimes(2);expect(navigate).toHaveBeenLastCalledWith('/stats');
 });
 it('stops listening once detached',()=>{
  stop();
  open(ok('sessions'));
  expect(navigate).not.toHaveBeenCalled();
  stop=attachPluginOpen(frame,navigate);
 });
 it('re-arms on a new trusted gesture inside the frame within the same activation window, while blocking synthetic clicks and bursts',()=>{
  stop();
  const doc=frame.contentDocument!;
  const handlers=new Map<string,(e:Event)=>void>();
  const addSpy=vi.spyOn(doc,'addEventListener').mockImplementation((type:string,fn:any)=>{
   handlers.set(type,fn);
  });
  const removeSpy=vi.spyOn(doc,'removeEventListener');
  stop=attachPluginOpen(frame,navigate);
  expect(addSpy).toHaveBeenCalled();

  // First open consumes the initial activation; burst stays single-navigation.
  open(ok('sessions'));open(ok('stats'));
  expect(navigate).toHaveBeenCalledTimes(1);

  // Untrusted (scripted) clicks/keydowns inside the frame never re-arm spent.
  doc.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true}));
  doc.dispatchEvent(new MouseEvent('click',{bubbles:true}));
  doc.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
  open(ok('stats'));
  expect(navigate).toHaveBeenCalledTimes(1);

  // A trusted pointerdown -> click -> open re-arms once without activation lapsing.
  handlers.get('pointerdown')!({isTrusted:true} as Event);
  handlers.get('click')!({isTrusted:true} as Event);
  open(ok('stats'));
  expect(navigate).toHaveBeenCalledTimes(2);
  expect(navigate).toHaveBeenLastCalledWith('/stats');

  // A click that follows a pointerdown that already posted does NOT double-arm.
  handlers.get('pointerdown')!({isTrusted:true} as Event);
  open(ok('sessions'));
  expect(navigate).toHaveBeenCalledTimes(3);
  handlers.get('click')!({isTrusted:true} as Event);
  open(ok('stats'));
  expect(navigate).toHaveBeenCalledTimes(3);

  // Repeated keydown does not re-arm; fresh Enter keydown re-arms once (followed click does not double-arm).
  handlers.get('keydown')!({isTrusted:true,key:'Enter',repeat:true} as unknown as Event);
  open(ok('stats'));
  expect(navigate).toHaveBeenCalledTimes(3);
  handlers.get('keydown')!({isTrusted:true,key:'Enter',repeat:false} as unknown as Event);
  open(ok('sessions'));
  expect(navigate).toHaveBeenCalledTimes(4);
  handlers.get('click')!({isTrusted:true} as Event);
  open(ok('stats'));
  expect(navigate).toHaveBeenCalledTimes(4);
  handlers.get('keyup')!({isTrusted:true,key:'Enter'} as unknown as Event);

  // Fallback trusted click without pointerdown/keydown (e.g. assistive tech) re-arms, but fails closed if activation is false.
  handlers.get('click')!({isTrusted:true} as Event);
  activation.isActive=false;
  open(ok('stats'));
  expect(navigate).toHaveBeenCalledTimes(4);
  activation.isActive=true;
  open(ok('stats'));
  expect(navigate).toHaveBeenCalledTimes(5);

  // Detach removes document listeners cleanly.
  stop();
  expect(removeSpy).toHaveBeenCalledWith('pointerdown',expect.any(Function),true);
  expect(removeSpy).toHaveBeenCalledWith('click',expect.any(Function),true);
  addSpy.mockRestore();removeSpy.mockRestore();
  stop=attachPluginOpen(frame,navigate);
 });
 it('re-binds frame gesture listeners across iframe load and tolerates inaccessible contentDocument',()=>{
  stop();
  const secondDoc=document.implementation.createHTMLDocument('reloaded');
  const secondAdd=vi.spyOn(secondDoc,'addEventListener');
  let activeDoc:Document|null=frame.contentDocument;
  Object.defineProperty(frame,'contentDocument',{configurable:true,get:()=>activeDoc});
  stop=attachPluginOpen(frame,navigate);
  activeDoc=secondDoc;
  frame.dispatchEvent(new Event('load'));
  expect(secondAdd).toHaveBeenCalledWith('pointerdown',expect.any(Function),true);
  Object.defineProperty(frame,'contentDocument',{configurable:true,get:()=>{throw new Error('cross-origin');}});
  expect(()=>frame.dispatchEvent(new Event('load'))).not.toThrow();
 });
});
