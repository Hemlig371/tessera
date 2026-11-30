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
