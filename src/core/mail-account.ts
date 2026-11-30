const providers = {
  mail: ['smtp.mail.ru','imap.mail.ru'],
  yandex: ['smtp.yandex.ru','imap.yandex.ru'],
  gmail: ['smtp.gmail.com','imap.gmail.com'],
} as const;
const domains = new Map([
  ['mail.ru','mail'], ['list.ru','mail'], ['bk.ru','mail'], ['inbox.ru','mail'], ['internet.ru','mail'],
  ['yandex.ru','yandex'], ['gmail.com','gmail'],
] satisfies [string,keyof typeof providers][]);

export const mailLimitOptions = [5,10,15,20] as const;
export const defaultMailLimit = 5;
export type Provider = 'auto' | 'other' | keyof typeof providers;
export type MailSettings = {
  provider:Provider; user:string; smtpHost:string; imapHost:string;
  smtpPort:number; imapPort:number; smtpSecurity:'tls'|'starttls';
};
export const defaultMailSettings:MailSettings = {
  provider:'auto',user:'',smtpHost:'',imapHost:'',smtpPort:465,imapPort:993,smtpSecurity:'tls',
};
const hostname=/^(?=.{1,253}$)[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)*$/i;
const validPort=(port:number)=>Number.isInteger(port)&&port>=1&&port<=65535;

export function mailAccount(input:string,password:string,settings=defaultMailSettings) {
  const address=input.trim();
  const match=/^([a-z\d.!#$%&'*+\-/=?^_`{|}~]+)@([a-z\d.-]+)$/i.exec(address);
  if(!match||address.length>254||!hostname.test(match[2]!))throw Error('invalidMailAddress');
  if(!password||password.length>1024||/[\r\n\0]/.test(password))throw Error('invalidMailPassword');
  if(settings.provider==='other'){
    const smtpHost=settings.smtpHost.trim().toLowerCase(), imapHost=settings.imapHost.trim().toLowerCase();
    const {smtpPort,imapPort,smtpSecurity}=settings;
    const user=settings.user.trim()||address;
    if(!hostname.test(smtpHost)||!hostname.test(imapHost)||!validPort(smtpPort)||!validPort(imapPort)||
      (smtpSecurity!=='tls'&&smtpSecurity!=='starttls')||user.length>254||/[\r\n\0:]/.test(user)){
      throw Error('invalidMailServers');
    }
    return {address,user,password,smtpHost,imapHost,smtpPort,imapPort,smtpSecurity,mailboxId:[imapHost,imapPort,user]};
  }
  const selected=settings.provider==='auto'?domains.get(match[2]!.toLowerCase()):settings.provider;
  const profile=selected&&providers[selected];
  if(!profile)throw Error('unsupportedMailDomain');
  const [smtpHost,imapHost]=profile;
  const mailboxId=domains.get(match[2]!.toLowerCase())===selected?undefined:[imapHost,993,address];
  return {address,user:address,password,smtpHost,imapHost,smtpPort:465,imapPort:993,smtpSecurity:'tls' as const,mailboxId};
}
export type MailAccount=ReturnType<typeof mailAccount>;
