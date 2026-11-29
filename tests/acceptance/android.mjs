import {chromium} from 'playwright';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
const adb=(...args)=>execFileSync('adb',args,{encoding:'utf8'}).trim();
const pid=adb('shell','pidof','app.tessera.personal');
adb('forward','tcp:9222','localabstract:webview_devtools_remote_'+pid);
const browser=await chromium.connectOverCDP('http://127.0.0.1:9222',{noDefaults:true});
try{
  const page=browser.contexts()[0].pages()[0];assert.ok(page);
  await page.getByRole('heading',{name:'Рабочая папка'}).waitFor({timeout:30000}).catch(async e=>{
    console.error('WebView:',await page.evaluate(()=>({ua:navigator.userAgent,url:location.href,body:document.body.innerText})));
    throw e;
  });
  await page.getByLabel('Почтовый адрес').fill('device@mail.ru');
  await page.getByLabel('Пароль приложения').fill('isolated-ci');
  await page.getByRole('button',{name:'Создать ключ'}).click();
  assert.match(await page.getByLabel('Ключ пространства').inputValue(),/^tessera-workspace:1:/);
  await page.getByRole('button',{name:'Выбрать папку'}).click();
  await new Promise(resolve=>setTimeout(resolve,1500));
  assert.match(adb('shell','dumpsys','activity','activities'),/mResumedActivity.*documentsui|topResumedActivity.*documentsui/i);
  adb('shell','input','keyevent','4');
  await page.getByRole('button',{name:'Выбрать папку'}).waitFor();
}finally{await browser.close();}
