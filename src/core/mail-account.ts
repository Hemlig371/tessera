const providers = new Map([
  ['mail.ru', ['smtp.mail.ru','imap.mail.ru']],
  ['yandex.ru', ['smtp.yandex.ru','imap.yandex.ru']],
  ['gmail.com', ['smtp.gmail.com','imap.gmail.com']]
] as const);
export function mailAccount(input: string, password: string) {
  const address = input.trim();
  const match = /^([^\s@<>]+)@([a-z0-9.]+)$/i.exec(address);
  const domain = match?.[2]?.toLowerCase();
  if (domain !== 'mail.ru' && domain !== 'yandex.ru' && domain !== 'gmail.com') throw new Error('Unsupported mail address');
  if (!password || /[\r\n\0]/.test(password)) throw new Error('Invalid app password');
  const [smtpHost, imapHost] = providers.get(domain)!;
  return {address,user:address,password,smtpHost,imapHost,smtpPort:465,imapPort:993};
}
