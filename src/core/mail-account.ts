const providers = new Map<string,readonly [string,string]>([
  ['mail.ru', ['smtp.mail.ru','imap.mail.ru']],
  ['list.ru', ['smtp.mail.ru','imap.mail.ru']],
  ['yandex.ru', ['smtp.yandex.ru','imap.yandex.ru']],
  ['gmail.com', ['smtp.gmail.com','imap.gmail.com']]
] as const);
export function mailAccount(input: string, password: string) {
  const address = input.trim();
  const match = /^([^\s@<>]+)@([a-z0-9.]+)$/i.exec(address);
  const domain = match?.[2]?.toLowerCase();
  if (!match) throw new Error('invalidMailAddress');
  const provider = domain ? providers.get(domain) : undefined;
  if (!provider) throw new Error('unsupportedMailDomain');
  if (!password || /[\r\n\0]/.test(password)) throw new Error('invalidMailPassword');
  const [smtpHost, imapHost] = provider;
  return {address,user:address,password,smtpHost,imapHost,smtpPort:465,imapPort:993};
}
