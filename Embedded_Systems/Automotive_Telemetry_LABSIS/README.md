# Sistema de Telemetria Automóvel em Tempo Real (LABSIS)

<p align="left">
  <img src="https://img.shields.io/badge/ISEP-LABSIS%202026%2F2027-004B87?style=flat-square" alt="ISEP LABSIS" />
  <img src="https://img.shields.io/badge/ATmega328P-Bare--Metal%20C-A8B9CC?style=flat-square&logo=c&logoColor=white" alt="ATmega328P C" />
  <img src="https://img.shields.io/badge/ESP8266-WiFi%20%26%20MQTT-10B981?style=flat-square" alt="ESP8266 MQTT" />
  <img src="https://img.shields.io/badge/Node--RED-Dashboard%20%26%20Flows-8F0000?style=flat-square&logo=nodered&logoColor=white" alt="Node-RED" />
  <img src="https://img.shields.io/badge/SQLite-25%2C374%20Vehicles-003B57?style=flat-square&logo=sqlite&logoColor=white" alt="SQLite" />
</p>

Sistema embebido *end-to-end* de aquisição, controlo térmico autónomo, transmissão sem fios (MQTT) e visualização em tempo real de parâmetros cinemáticos, geográficos, térmicos e de luminosidade de um veículo, desenvolvido no âmbito da unidade curricular de **Laboratório de Sistemas (LABSIS)** da Licenciatura em Engenharia Eletrotécnica e de Computadores (**LEEC — ISEP**).

* **Autores:** Daniel Afonso (1240570) · Marcel da Silva (1240575)
* **Fluxos Node-RED:** [LABSIS-node-red-JSON](https://github.com/daniel-af25/LABSIS-node-red-JSON)
* **Simulador 2D/3D (Extra):** [telemetry-sim](https://github.com/daniel-af25/telemetry-sim) · [App Web](https://daniel-af25.github.io/telemetry-sim/)
* **Documentação Original:** [Especificação do Projeto (PDF)](./docs/Especificacao_Telemetria_Automovel.pdf)
* **Estado Atual:** **Concluído e validado em estrada** — firmware v15, ponte ESP8266 com OTA, OLED, dashboard Node-RED, debrief PDF/CSV v2.3, PCB V3 e caixa impressa em 3D (5 viagens reais / ~104 km).

---

## Arquitetura do Sistema

O sistema divide-se em 4 blocos funcionais — da aquisição de sensores em *bare-metal* até à visualização e análise em servidor local:

<p align="center">
  <img src="./docs/diagrama_blocos.png" alt="Diagrama de Blocos do Sistema" width="680" />
</p>

---

## 1. Firmware ATmega328P v15 (`bare-metal` C @ 16 MHz)

Código-fonte completo (versão 15 utilizada nos ensaios): [`src/main.c`](./firmware/atmega328p/src/main.c) · lógica pura testável: [`include/telemetry_logic.h`](./firmware/atmega328p/include/telemetry_logic.h) · testes unitários: [`test/test_logic/test_logic.c`](./firmware/atmega328p/test/test_logic/test_logic.c)

Programado diretamente sobre os registos do microcontrolador (sem bibliotecas de abstração Arduino):

* **Amostragem & Filtragem (5 Hz):** IMU **MPU6050** (I²C 400 kHz, ±8 g / ±1000 °/s, DLPF 20 Hz) amostrada a cada **5 ms** com média de ~40 amostras → 1 pacote JSON a cada **200 ms**.
* **Luminosidade (BH1750):** leitura digital I²C (endereço `0x23`) a cada **200 ms**, reportada no campo `lux` (omitido se o sensor estiver ausente).
* **GPS NEO-6M (UBX Binário):** configurado no arranque em `PROGMEM` para **5 Hz**, modo dinâmico **Automotive**, 115200 bps e apenas trama `RMC` ativa (reduz *burst* de >400 B para ~70 B). Inclui envio *bit-banged* exato a 115108 bps para reconfiguração de um GPS já a 115200 bps.
* **Arquitetura Não-Bloqueante (3 ISRs):** `TIMER0_COMPA_vect` (base de tempo de 1 ms + LED de estado a 1 Hz), `USART_RX_vect` (*ring buffer* de 256 B) e `USART_UDRE_vect` (envio assíncrono do JSON até 368 caracteres).
* **Robustez & Recuperação Automática:** *Watchdog* de 2 s, recuperação do barramento I²C preso, verificação periódica dos registos do MPU6050 e recuperação automática do GPS se perder alimentação em andamento (com pausa controlada de 1,1 s).
* **Controlo Térmico & Botão de Viagem:** ventoinha de 5 V DC via MOSFET + díodo *flyback* (Timer1 Fast PWM 10 bits em `PB2`, histerese 19/20 °C, *kick-start* de 200 ms a 100%); botão físico em `D8` (toque breve inicia gravação, pressão de 2 s termina).
* **ADC (`AREF`) & Relógio:** alternância entre referência interna de **1,1 V** (**LM35Z**) e **5 V** (bateria em `ADC1`), com 160 ms de estabilização; conversão UTC → hora local de Portugal (WET/WEST).
* **Testes Unitários em PC:** validação automática de checksum NMEA, conversão nós → km/h, `lux`, cadência de envio (100–250 ms), recuperação do GPS e pior caso do JSON (368 B < limite MQTT de 481 B).

---

## 2. Ponte Wi-Fi ESP8266 & Painel OLED

Código-fonte: [`firmware/esp8266/src/main.cpp`](./firmware/esp8266/src/main.cpp) · [`platformio.ini`](./firmware/esp8266/platformio.ini)

* **Ponte UART → MQTT (`5 Hz`):** `Serial.setRxBufferSize(1024)`, buffer MQTT de **512 B**, `TCP_NODELAY` e *parsing zero-heap* (`strstr`). Publica em `isep/labsis/telemetry_01` e recebe `isep/labsis/rec_status` (confirmação real de `REC ON/OFF` pelo servidor).
* **Resiliência & WiFiManager:** *Captive Portal* **`ESP-Telemetry-Setup`** (`192.168.4.1`) com persistência em EEPROM, *Last Will* (`ONLINE`/`OFFLINE`), *heartbeat* de 10 s em `debug_01` e aviso `NO DATA` no OLED após 3 s sem tramas.
* **Atualização sem Fios (OTA):** suporte duplo via **PlatformIO** (`espota`, com barra de progresso no OLED) e navegador (`http://<IP>/update`, mDNS `esp-telemetry.local`), protegido por palavra-passe.
* **Display OLED 128×64 (I²C 400 kHz):** estado Wi-Fi + RSSI, estado MQTT (`M:OK` / `M:E#`), bateria, estado GPS, `REC ON/OFF`, temperatura e velocidade.

<p align="center">
  <img src="./docs/oled_panel.jpg" alt="Painel OLED em tempo real na PCB V3" width="340" />
</p>

---

## Hardware: Breadboard → PCB V3 & Caixa 3D

A montagem evoluiu da *breadboard* de validação inicial (novembro) para uma **PCB V3** de duas camadas (116 × 82 mm, plano de massa, módulos em *headers*) alimentada por *powerbank* interna de 5 V e alojada numa **caixa impressa em 3D** de dois pisos.

<table>
  <tr>
    <td align="center"><img src="./docs/breadboard.jpg" alt="Montagem em breadboard" width="300" /><br /><sub>Montagem inicial em breadboard</sub></td>
    <td align="center"><img src="./docs/pcb_v3.jpg" alt="PCB V3 completa" width="300" /><br /><sub>PCB V3 completa em funcionamento</sub></td>
    <td align="center"><img src="./docs/caixa_3d.jpg" alt="Modelo 3D da caixa" width="300" /><br /><sub>Modelo 3D da caixa (dois pisos)</sub></td>
  </tr>
</table>

<p align="center">
  <a href="./docs/demo_irl.mp4">
    <img src="./docs/demo_irl.gif" alt="Demonstração em estrada — habitáculo e painel em tempo real" width="600" />
  </a><br />
  <sub>Ensaio real em estrada (~78 km/h) com transição para o painel de telemetria ao vivo — <a href="./docs/demo_irl.mp4">abrir vídeo MP4 (30 fps)</a></sub>
</p>

---

## 3. Backend Node-RED & Dashboard em Tempo Real

Fluxos exportados: [`nodered/flows.json`](./nodered/flows.json) *(ver também [LABSIS-node-red-JSON](https://github.com/daniel-af25/LABSIS-node-red-JSON))*

Organizado em **8 grupos de fluxos**: inicialização da BD, tema *Cyber Cockpit*, telemetria e dinâmica em tempo real, alarmes de segurança, navegação GPS, perfis de condutor/veículo, gravação de sessões (incluindo `lux`) e geração automática de relatórios PDF por email.

* **Dashboard & Dinâmica:** mapa Leaflet/Worldmap com *Auto-Follow*, velocímetro, temperatura, luminosidade, *Yaw Rate*, forças G (`X/Y/Z`), raio de curva (`R = v / ω`) e filtro de saltos Doppler.
* **Catálogo vs. Frota Ativa:** a tabela `car_catalog` (**25 374 automóveis**) só é consultada sob pedido em cascata ao adicionar um novo veículo; em operação a 5 Hz é usada apenas a tabela leve `vehicles`.

<p align="center">
  <img src="./docs/dashboard_live.png" alt="Dashboard Node-RED em Tempo Real" width="820" />
</p>

<p align="center">
  <a href="./docs/demo_dashboard.mp4">
    <img src="./docs/demo_dashboard.gif" alt="Gravação em tempo real do painel Node-RED no telemóvel" width="320" />
  </a><br />
  <sub>Gravação real no telemóvel em autoestrada (~111 km/h, ~1550 lux, ondas G-Force e mapa em nó rodoviário) — <a href="./docs/demo_dashboard.mp4">abrir vídeo MP4 (30 fps)</a></sub>
</p>

<p align="center">
  <img src="./docs/dashboard_catalog.png" alt="Catálogo de Veículos no Dashboard" width="680" />
</p>

<details>
<summary>Ver arquitetura completa dos 8 grupos de fluxos no Node-RED</summary>
<br />
<p align="center">
  <img src="./docs/nodered_flows.png" alt="Fluxos Node-RED" width="820" />
</p>
</details>

---

## 4. Base de Dados Relacional (SQLite)

Ficheiros em [`database/`](./database/):

* [`database/schema.sql`](./database/schema.sql) — script DDL das 5 tabelas (incluindo coluna `lux` e índice `idx_catalog_lookup`).
* [`database/labsis_telemetry_seed.db`](./database/labsis_telemetry_seed.db) — BD pronta a usar (**6,9 MB**) com o catálogo de **25 374 veículos** e sem dados pessoais ou viagens.

<p align="center">
  <img src="./docs/db_schema.png" alt="Modelo Relacional SQLite" width="820" />
</p>

---

## 5. Segurança, Motor de Debrief PDF & CSV (v2.3.0)

* **Deteção de Acidentes:** dispara em impactos `≥ 3,5 G` ou capotamento (`≥ 120 °/s` ou veículo invertido), enviando alertas por **Email (SMTP)** e **Telegram** com link para o Google Maps (*cooldown* de 60 s).
* **Motor de Debrief ([`nodered/generate_trip_debrief.js`](./nodered/generate_trip_debrief.js) + [`nodered/telemetry-core.cjs`](./nodered/telemetry-core.cjs)):** partilha o mesmo núcleo de cálculo com o simulador:
  * Tara estacionária 3D, compensação de inclinação da estrada e **círculo de atrito de Kamm assimétrico** por modelo e carga real.
  * Auditoria de 7 categorias de incidentes, 5 pilares de condução e **margem de erro por simulação Monte Carlo (400×, intervalo de 90 %)**.
  * Geração de PDF A4 (mapa OpenStreetMap + diagrama G-G + geocodificação inversa) e exportação CSV de 5 Hz (incluindo `lux`) pronta para o `telemetry-sim`.

<table>
  <tr>
    <td align="center"><img src="./docs/email_acidente.png" alt="Email de Alerta de Acidente" width="400" /><br /><sub>Alerta automático de impacto (Email + Telegram)</sub></td>
    <td align="center"><img src="./docs/email_debrief.png" alt="Email de Debrief" width="400" /><br /><sub>Resumo da viagem enviado automaticamente por email</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="./docs/debrief_page1.jpg" alt="Debrief PDF Página 1" width="400" /><br /><sub>Relatório PDF v2.3 — Página 1 (132 km/h, 1306 lux, G-G, 5 Pilares e Margem de Erro)</sub></td>
    <td align="center"><img src="./docs/debrief_page2.jpg" alt="Debrief PDF Página 2" width="400" /><br /><sub>Relatório PDF v2.3 — Página 2 (Trajetória GPS Porto–Santa Maria da Feira e Black Box)</sub></td>
  </tr>
</table>

---

## Como Implementar / Executar

1. **ATmega328P (PlatformIO):** na pasta `firmware/atmega328p/`, executar `pio run` (placa `nanoatmega328new`). Para testar a lógica pura no PC:
   ```powershell
   gcc -std=c11 -Wall -Wextra -Iinclude test/test_logic/test_logic.c -o test_logic.exe
   ./test_logic.exe
   ```
2. **ESP8266 (PlatformIO):** editar as credenciais em [`firmware/esp8266/src/main.cpp`](./firmware/esp8266/src/main.cpp) (`DEFAULT_SSID`, `DEFAULT_PASSWORD`, `DEFAULT_MQTT_SERVER`, `OTA_PASSWORD`) ou configurar via portal `ESP-Telemetry-Setup`.
3. **Base de Dados SQLite:** copiar [`database/labsis_telemetry_seed.db`](./database/labsis_telemetry_seed.db) como `labsis_telemetry.db` *(ou criar de raiz com `database/schema.sql`)*.
4. **Broker & Node-RED:** iniciar **Mosquitto** (porta `1883`), importar [`nodered/flows.json`](./nodered/flows.json) no **Node-RED** (`http://localhost:1880`), ajustar o caminho da BD no nó `sqlitedb` e configurar SMTP/Telegram.
5. **Motor de Debrief (Node.js 22+):** manter [`nodered/generate_trip_debrief.js`](./nodered/generate_trip_debrief.js) e [`nodered/telemetry-core.cjs`](./nodered/telemetry-core.cjs) na mesma pasta *(variáveis opcionais: `LABSIS_DB_PATH`, `LABSIS_REPORTS_DIR`, `LABSIS_CSV_DIR`, `LABSIS_EDGE_PATH` e `LABSIS_GEOCODE_CACHE_PATH`)*.

---

## Estrutura de Ficheiros

```text
Automotive_Telemetry_LABSIS/
├── README.md
├── database/
│   ├── labsis_telemetry_seed.db     # SQLite pronta a usar (esquema + 25 374 veículos)
│   └── schema.sql                   # DDL das 5 tabelas e índices (inclui lux)
├── docs/
│   ├── Especificacao_Telemetria_Automovel.pdf
│   ├── breadboard.jpg
│   ├── caixa_3d.jpg
│   ├── dashboard_catalog.png
│   ├── dashboard_live.png
│   ├── db_schema.png
│   ├── debrief_page1.jpg
│   ├── debrief_page2.jpg
│   ├── demo_dashboard.gif
│   ├── demo_dashboard.mp4
│   ├── demo_irl.gif
│   ├── demo_irl.mp4
│   ├── diagrama_blocos.png
│   ├── email_acidente.png
│   ├── email_debrief.png
│   ├── nodered_flows.png
│   ├── oled_panel.jpg
│   └── pcb_v3.jpg
├── firmware/
│   ├── atmega328p/                  # Firmware v15 completo (PlatformIO + testes PC)
│   │   ├── README.md
│   │   ├── platformio.ini
│   │   ├── include/telemetry_logic.h
│   │   ├── src/main.c
│   │   └── test/test_logic/test_logic.c
│   └── esp8266/                     # Ponte UART→MQTT + OLED + OTA (PlatformIO)
│       ├── platformio.ini
│       └── src/main.cpp
└── nodered/
    ├── flows.json                   # Fluxos completos do dashboard e backend
    ├── generate_trip_debrief.js     # Motor Node.js v2.3.0 de debrief PDF + CSV
    └── telemetry-core.cjs           # Núcleo de física e pontuação partilhado
```
