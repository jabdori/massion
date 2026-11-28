import {readFile,writeFile,rename,rm} from 'node:fs/promises';

export interface DesktopSettings {installedVersion:string;notifications:boolean;restartRequired:boolean;restartStatus:'idle'|'restarting'|'unknown';update:'unknown'}
export class DesktopLifecycle {
 readonly notifications:boolean;
 #file:string;#version:string;#desired:boolean;#legacyMenuBarItem:boolean|undefined;#drain:()=>Promise<{status:string}>;#relaunch:()=>void;
 #saving=Promise.resolve();#restart:Promise<DesktopSettings>|undefined;#status:DesktopSettings['restartStatus']='idle';
 private constructor(file:string,version:string,notifications:boolean,legacyMenuBarItem:boolean|undefined,drain:()=>Promise<{status:string}>,relaunch:()=>void){this.#file=file;this.#version=version;this.notifications=notifications;this.#desired=notifications;this.#legacyMenuBarItem=legacyMenuBarItem;this.#drain=drain;this.#relaunch=relaunch;}
 static async open(file:string,version:string,drain:()=>Promise<{status:string}>,relaunch:()=>void){
  let notifications=true,showMenuBarItem:boolean|undefined;
  try{
   const value=JSON.parse(await readFile(file,'utf8'));
   if(!value||typeof value.notifications!=='boolean'||Object.keys(value).some(key=>key!=='notifications'&&key!=='showMenuBarItem')||Object.hasOwn(value,'showMenuBarItem')&&typeof value.showMenuBarItem!=='boolean')throw Error('Invalid notification settings');
   ({notifications,showMenuBarItem}=value);
  }
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  return new DesktopLifecycle(file,version,notifications,showMenuBarItem,drain,relaunch);
 }
 read():DesktopSettings{return {installedVersion:this.#version,notifications:this.#desired,restartRequired:this.#desired!==this.notifications,restartStatus:this.#status,update:'unknown'};}
 async saveNotifications(value:boolean){
  if(typeof value!=='boolean')throw Error('Invalid notification setting');
  if(this.#restart)throw Error('Restart already requested');
  const save=this.#saving.then(async()=>{const temporary=this.#file+'.tmp';try{await writeFile(temporary,JSON.stringify({notifications:value,showMenuBarItem:this.#legacyMenuBarItem})+'\n',{mode:0o600});await rename(temporary,this.#file);this.#desired=value;}finally{await rm(temporary,{force:true});}});
  this.#saving=save.catch(()=>{});await save;return this.read();
 }
 restart(){
  if(this.#restart)return this.#restart;
  this.#status='restarting';
  const attempt=(async()=>{
   let refused=false;
   try{await this.#saving;const result=await this.#drain();if(result.status!=='drained')throw Error('Unconfirmed daemon drain');this.#relaunch();}
   catch(error){this.#status='unknown';refused=(error as NodeJS.ErrnoException|null|undefined)?.code==='restart-refused';}
   const settings=this.read();
   // A stop refused before any signal was sent (stopCoreForRestart in daemon-runner.mjs) left nothing
   // half-stopped: this request reports the refusal, later requests are not answered with it.
   if(refused){this.#restart=undefined;this.#status='idle';}
   return settings;
  })();
  this.#restart=attempt;
  return attempt;
 }
}
