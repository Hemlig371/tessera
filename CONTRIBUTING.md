# Разработка

Последний [релиз](https://github.com/Hemlig371/tessera/releases)

## Сборка и тесты

Общие требования — Node.js 24 и npm. Для Windows и macOS нужен стабильный Rust и системные зависимости [Tauri](https://v2.tauri.app/start/prerequisites/). Для Android нужны JDK 21, SDK Platform 36 и Build Tools 36.0.0.

```sh
npm ci
npm run lint
npm run build
npm test
```

| Команда | Назначение |
| --- | --- |
| `npm run dev:desktop` | Запуск настольной версии для разработки |
| `npm run build:desktop` | Сборка настольного установщика на целевой платформе |
| `npm run build:android` | Сборка отладочного APK |
| `cargo test --manifest-path src-tauri/Cargo.toml --locked` | Тесты нативного кода |
| `node tests/acceptance/sync.mjs` | Обмен между двумя профилями после сборки интерфейса |
| `node tests/acceptance/mail-server.mjs` | Проверки через локальный GreenMail |

Файл `licenses/third-party.txt` генерируется при установке npm-зависимостей и перед сборкой Tauri. При необходимости его можно обновить командой `npm run licenses`.

Для двух последних команд установите Chromium через `npx playwright install chromium` или задайте `CHROMIUM_PATH`. Для GreenMail нужны Java, `keytool` и Cargo. В CI также проверяются установленные сборки и обмен Windows ↔ Android в обе стороны.

Если Android CI останавливается на `uiautomator dump`, нужно проверить точную ошибку и этап, до которого дошёл тест. Сбой снятия интерфейса может произойти до проверки почтового обмена.

### Резервный SMTP на Desktop

Для сборки нужны Python 3.12+, CMake и компилятор платформы (Visual Studio с C++ на Windows, Xcode с make и Perl на macOS). Перед первым прямым запуском Cargo выполните `npm run build:desktop`. Хуки Tauri для сборки и разработки вызывают `scripts/build-curl.py`. Они берут исходники [curl 8.24.0](https://curl.se/download/) и для macOS [OpenSSL 3.5.10](https://github.com/openssl/openssl/releases/tag/openssl-3.5.10), сверяют SHA-256 до распаковки и создают sidecar для целевой архитектуры. При обновлении зависимостей сверяйте подписи выпусков, хеши, лицензии и проверку версии установленного приложения.

Windows использует статическую libcurl, статическую CRT, Schannel и SSPI. На macOS OpenSSL связан статически, системное доверие обеспечивает Apple SecTrust. Подпись вложенной программы выполняется до упаковки приложения. Тексты лицензий поставляются в `binaries/curl-notices.txt`. Пользователю не нужны отдельная установка curl и настройка PATH. Системный curl в отдельных тестовых утилитах CI не входит в зависимости приложения.

Основной транспорт обрабатывает PLAIN и LOGIN. Выбор резервного механизма остаётся за libcurl, включая CRAM-MD5. Проект curl удалил NTLM в версии 8.24.0. Серверы только с NTLM несовместимы с этой поставкой.
