# Conversor CC/CC Buck com Controlo PI Digital (XMC4700)

<p align="left">
  <img src="https://img.shields.io/badge/ISEP-ELTRP--EC%202026%2F27-004B87?style=flat-square" alt="ISEP ELTRP-EC" />
  <img src="https://img.shields.io/badge/Infineon%20XMC4700-ARM%20Cortex--M4F-0A7E8C?style=flat-square" alt="Infineon XMC4700" />
  <img src="https://img.shields.io/badge/DAVE%204-C%20%7C%20PWM%20%2B%20ADC-A8B9CC?style=flat-square&logo=c&logoColor=white" alt="DAVE 4 C" />
  <img src="https://img.shields.io/badge/PLECS-Closed--Loop%20Sim-1E3A8A?style=flat-square" alt="PLECS Simulation" />
  <img src="https://img.shields.io/badge/Micrium%20%C2%B5C%2FProbe-Real--Time%20GUI-10B981?style=flat-square" alt="Micrium GUI" />
</p>

Projeto completo de **Eletrónica de Potência (ELTRP-EC)** desenvolvido na Licenciatura em Engenharia Eletrotécnica e de Computadores (**LEEC — ISEP**): conceção, dimensionamento, simulação em malha fechada (**PLECS**), montagem em placa perfurada, firmware de controlo PI discreto no microcontrolador **Infineon XMC4700** (**DAVE 4**) e validação experimental em bancada com telemetria e sintonização em tempo real via **Micrium µC/Probe**.

* **Autores:** Daniel Afonso (1240570) · Marcel da Silva (1240575)
* **Código Principal (Controlador PI + PWM/ADC):** [`firmware/main.c`](./firmware/main.c)
* **Documentação Oficial e Guiões:**
  * [Especificação — Parte de Potência (PDF)](./docs/Apresentacao_Projeto_Potencia.pdf)
  * [Especificação — Parte de Controlo (PDF)](./docs/Apresentacao_Projeto_Controlo.pdf)
  * [Relatório de Sintonização PI & Guia Experimental (PDF)](./docs/Resumo_Sintonizacao_PI.pdf)

---

## Demonstração em Tempo Real (Bancada + Micrium µC/Probe)

O ensaio abaixo mostra o conversor Buck real (`Vin = 18 V`, `fsw = 25 kHz`, modo **Closed-Loop PI** com `Kp = 0,01` e `Ki = 30,0`) a responder em tempo real a degraus consecutivos na tensão de referência (`9 V → 12 V → 14 V → 4 V → 7 V → 1 V → 0 V`) através da interface **Micrium µC/Probe** ligada por SWD (SEGGER J-Link @ 12 MHz):

<p align="center">
  <img src="./media/micrium_demo.gif" alt="Demonstração em tempo real do Conversor Buck na GUI Micrium" width="820" />
</p>

* Vídeo completo em maior resolução: [`media/micrium_demo.mp4`](./media/micrium_demo.mp4)

<table>
  <tr>
    <td align="center" width="58%"><img src="./media/micrium_gui.png" alt="Interface Micrium µC/Probe em malha fechada (12 V)" width="520" /><br /><sub>GUI Micrium µC/Probe em regime permanente (degrau 9 V → 12 V, <code>erro = 0,00 V</code>)</sub></td>
    <td align="center" width="42%"><img src="./media/bench_setup.jpg" alt="Montagem experimental na bancada" width="320" /><br /><sub>Bancada de ensaios: fonte dupla TENMA (<code>18,0 V</code> potência / <code>14,9 V</code> driver isolado), placa Buck e XMC4700 Relax Kit</sub></td>
  </tr>
</table>

---

## 1. Arquitetura de Hardware e Especificações

O andar de potência implementa a topologia **Buck (abaixadora)** com filtro LC em **Modo de Condução Contínua (CCM)** e acionamento através do *gate driver* opto-isolado **LTV3120** (mantendo a massa de `15 V` do *driver* totalmente isolada da massa de potência e dos `3,3 V` do microcontrolador).

| Subsistema / Parâmetro | Valor / Referência | Notas Técnicas |
| :--- | :--- | :--- |
| **Topologia & Regime** | Buck (abaixador), CCM | Tensão nominal `18 V → 9 V` (referência PI ajustável `0–14 V`; especificação `5–25 V`) |
| **Frequência de Comutação (`fsw`)** | `25 kHz` (`Ts = 40 µs`) | Ajustável em tempo real entre `10 kHz` e `40 kHz` via GUI |
| **MOSFET & Díodo** | `BS170` · `1N4937` | Díodo *fast-recovery* e resistência de gate `RG ∈ [39 Ω, 100 Ω]` |
| **Driver Isolado** | `LTV3120` (DIP-8) | Alimentação isolada a `15 V` com condensador cerâmico de desacoplamento `0,1 µF` |
| **Filtro LC de Saída** | `L = 3,3 mH` (`Isat = 0,32 A`) · `Cout = 5 µF` | Frequência natural `f0 ≈ 1239 Hz` (`ζ ≈ 0,11`); ondulação alvo `≤ 1%` |
| **Carga & Sensor de Corrente** | `Ro = 120 Ω` (`3 W`) · `Rshunt = 0,33 Ω` | Potência máxima `Pmáx = 3 W`; limite de corrente na fonte `300 mA` |
| **Sensorização de `Vout`** | Divisor `98,8 kΩ / 14,97 kΩ` + Filtro RC (`30 kΩ`, `10 nF`) | Ganho inverso `k = 113,77 / 14,97 ≈ 7,60`; filtro passa-baixo `fc ≈ 370 Hz` para o ADC (`0–3,3 V`) |

<table>
  <tr>
    <td align="center" width="50%"><img src="./media/buck_pcb_top.jpg" alt="Vista superior da placa perfurada do conversor Buck" width="430" /><br /><sub>Placa perfurada (vista superior): bobine <code>3,3 mH</code>, resistência de carga <code>120 Ω (3 W)</code>, LTV3120 em socket DIP-8 e divisor/filtro RC</sub></td>
    <td align="center" width="50%"><img src="./media/buck_pcb_bottom.jpg" alt="Vista inferior das pistas soldadas" width="340" /><br /><sub>Vista inferior: ligações soldadas e separação física entre a massa isolada dos <code>15 V</code> e a massa de potência/controlo</sub></td>
  </tr>
</table>

---

## 2. Firmware Embebido — Infineon XMC4700 (DAVE 4)

Código-fonte comentado: [`firmware/main.c`](./firmware/main.c) · Configurações de periféricos DAVE 4: [`firmware/dave_config/`](./firmware/dave_config)

### Periféricos e Sincronização por Hardware
* **Relógio de Sistema (`CLOCK_XMC4`):** `144 MHz` via PLL a partir do cristal externo `OSCHP` de `12 MHz` ([`clock_xmc4_conf.c`](./firmware/dave_config/clock_xmc4_conf.c)).
* **Geração PWM (`PWM_0`):** `CCU42` Slice 0 em modo *edge-aligned* no pino **`P3.0`**, resolução de *duty cycle* `0..10000` (`0,00%..100,00%`), com evento *Period Match* (`SR3`) a disparar o ADC em cada ciclo de comutação ([`pwm_conf.c`](./firmware/dave_config/pwm_conf.c)).
* **Aquisição ADC (`ADC_MEASUREMENT_0`):** VADC de **12 bits** (`0..4095` → `0..3,3 V`) no canal `VADC_G0.CH6` (pino **`P14.6`**), convertido por disparo externo no *Period Match* do PWM e tratado na ISR **`interrupt_ADC()`** (`IRQ_Hdlr_16`, prioridade `63`) a cada `Ts = 40 µs` ([`adc_measurement_conf.c`](./firmware/dave_config/adc_measurement_conf.c), [`adc_measurement_conf.h`](./firmware/dave_config/adc_measurement_conf.h)).

### Lei de Controlo PI Discreta e Proteções
Na rotina `interrupt_ADC()`, a tensão medida é reconstruída (`vout = vadc * (113.770F / 14.97F)`) e aplicada à aproximação trapezoidal (**Tustin**) do controlador PI:

```text
e[n] = vout_reference - vout
u[n] = u[n-1] + Kp · (e[n] - e[n-1]) + Ki · (Ts / 2) · (e[n] + e[n-1])
```

Mecanismos implementados em [`firmware/main.c`](./firmware/main.c):
* **Anti-Windup & Saturação:** `u[n]` é limitado a `[0,00; 0,85]` (`DUTY_MAX = 85%` para proteção do *gate driver*), sendo o valor saturado (`pi_out_sat`) guardado em `prev_pi_out` para evitar acumulação integral.
* **Transição *Bumpless* (Malha Aberta ↔ Malha Fechada):** enquanto `closed_loop = false`, o firmware mantém `prev_pi_out = duty_cycle` e `prev_error = 0`, garantindo comutação suave sem saltos na saída.
* **Soft-Start & Paragem Segura:** ao arrancar diretamente em malha fechada, o *duty cycle* inicia em `0%`; ao desativar `system_on_off`, o temporizador `CCU4` é parado, os contadores/flags são limpos e os estados do PI reiniciados.
* ***Clamping* de Segurança em Tempo Real:** `vout_reference ∈ [0, 14] V`, `freq ∈ [10, 40] kHz`, `kp ∈ [0, 5]` e `ki ∈ [0, 5000]`, mais botão *one-shot* `load_calibrated_pi` para aplicar os ganhos calibrados (`Kp = 0,01`, `Ki = 30,0`).

---

## 3. Simulação em PLECS & Sintonização PI

Modelo de simulação: [`simulation/buck_converter_projeto_malha_fechada.plecs`](./simulation/buck_converter_projeto_malha_fechada.plecs) · Análise detalhada: [`docs/Resumo_Sintonizacao_PI.pdf`](./docs/Resumo_Sintonizacao_PI.pdf)

Antes dos ensaios na bancada, foi desenvolvido um modelo completo em **PLECS** com um bloco `C-Script` discreto (`Ts = 40 µs`) que replica 1:1 a equação de controlo e as unidades normalizadas (`duty_cycle ∈ [0, 1]`) de [`firmware/main.c`](./firmware/main.c).

1. **Método de Ziegler-Nichols (Oscilação Contínua):** com `Ki = 0`, aumentou-se `Kp` de `0,005` até atingir oscilação sustentada de amplitude constante em `Kcu = 0,04`, medindo-se o período crítico `Tu = 0,82 ms` (`fu ≈ 1220 Hz`).
2. **Ajuste Fino (*Fine-Tuning*) & Calibração Experimental:** reduziu-se `Kp` para `0,010` (evitando excitar a ressonância do filtro LC a `≈ 1239 Hz`) e ajustou-se `Ki` entre `30,0` (bancada real) e `40,0–45,0` (PLECS ideal).

| Ensaio / Sintonização | `Kp` | `Ki` | Tempo Estab. (`9 → 12 V`) | *Overshoot* | Pico `IL` (Arranque / Degrau) | Contexto |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **Ziegler-Nichols Inicial** | `0,018` | `26,3` | `≈ 7 ms` | `0%` | `0,14 A / 0,15 A` | PLECS (ringing inicial `≈ 6 ms`) |
| **Fine-Tuning A (PLECS)** | `0,010` | `40,0` | `≈ 3 ms` | `≈ 0%` | `0,12 A / 0,14 A` | PLECS (compromisso ótimo sem overshoot) |
| **Fine-Tuning B (PLECS)** | `0,010` | `45,0` | `≈ 2,5 ms` | `≈ 1–1,5%` | `0,12 A / 0,145 A` | PLECS (resposta mais rápida) |
| **Preset Calibrado (Hardware)** | `0,010` | `30,0` | Tempo real estável | `≈ 0%` | `< 0,30 A` (CCM) | Bancada XMC4700 (compensa atrasos reais e ruído ADC) |

---

## 4. Validação Experimental (Osciloscópio & GUI Micrium)

Os ensaios no osciloscópio **UNI-T UPO2072CS** confirmam a comutação limpa do MOSFET a `25 kHz` (`T = 40 µs`, `VDS ≈ 18 Vpp`) e o funcionamento contínuo da corrente na bobine (**CCM**), cuja ondulação triangular medida sobre `Rshunt = 0,33 Ω` é de aproximadamente `18 mVpp` (`ΔIL ≈ 55 mApp`).

<table>
  <tr>
    <td align="center" width="50%"><img src="./media/scope_switching_node.jpg" alt="Oscilograma do nó de comutação a 25 kHz" width="430" /><br /><sub>Nó de comutação (<code>10 µs/div</code>, <code>6 V/div</code> AC): onda quadrada a <code>25 kHz</code> com amplitude <code>≈ 18 Vpp</code></sub></td>
    <td align="center" width="50%"><img src="./media/scope_inductor_current.jpg" alt="Oscilograma da ondulação da corrente na bobine via Rshunt" width="430" /><br /><sub>Tensão em <code>Rshunt = 0,33 Ω</code> (<code>10 µs/div</code>, <code>19,6 mV/div</code> AC): ondulação triangular <code>≈ 18 mVpp</code> (<code>ΔIL ≈ 55 mApp</code> em CCM)</sub></td>
  </tr>
</table>

A interface [`gui/micrium_projeto_controlo_v3.wspx`](./gui/micrium_projeto_controlo_v3.wspx) mapeia 13 símbolos do firmware em tempo real via **SEGGER J-Link (SWD @ 12 MHz)**, permitindo alternar entre malha aberta e malha fechada (`system_on_off`, `closed_loop`), ajustar `freq`, `duty_percentage`, `vout_reference`, `kp`, `ki`, acionar o *preset* `load_calibrated_pi` e monitorizar `vout`, `error`, `vadc`, `counter_pwm` e o gráfico temporal `vout_reference` vs `vout`.

---

## Estrutura de Ficheiros

```text
Buck_Converter_XMC4700/
├── README.md
├── docs/
│   ├── Apresentacao_Projeto_Controlo.pdf              # Requisitos da parte de controlo (PWM + GUI)
│   ├── Apresentacao_Projeto_Potencia.pdf              # Requisitos, esquemático e dimensionamento
│   └── Resumo_Sintonizacao_PI.pdf                     # Sintonização PLECS (Ziegler-Nichols) e guia de bancada
├── firmware/
│   ├── main.c                                         # Controlador PI discreto, máquina de estados PWM e proteções
│   └── dave_config/
│       ├── DAVE.c                                     # Inicialização dos DAVE APPs
│       ├── adc_measurement_conf.c                     # Configuração VADC 12 bits (VADC_G0.CH6 / P14.6)
│       ├── adc_measurement_conf.h                     # Mapeamento interrupt_ADC -> IRQ_Hdlr_16
│       ├── board_pin_label.bpl                        # Mapeamento de pinos do XMC4700 Relax Kit
│       ├── clock_xmc4_conf.c                          # PLL a 144 MHz a partir de cristal OSCHP 12 MHz
│       └── pwm_conf.c                                 # CCU42 Slice 0 no pino P3.0 (Period Match -> SR3)
├── gui/
│   └── micrium_projeto_controlo_v3.wspx               # Workspace Micrium µC/Probe (13 variáveis em tempo real)
├── media/
│   ├── bench_setup.jpg                                # Bancada completa (TENMA, PCB Buck e XMC4700)
│   ├── buck_pcb_bottom.jpg                            # Pistas soldadas e isolamento das massas
│   ├── buck_pcb_top.jpg                               # Componentes montados na placa perfurada
│   ├── micrium_demo.gif                               # Demonstração animada dos degraus em malha fechada
│   ├── micrium_demo.mp4                               # Vídeo completo da interface em funcionamento
│   ├── micrium_gui.png                                # Captura da GUI Micrium em regime permanente
│   ├── scope_inductor_current.jpg                     # Oscilograma da corrente na bobine (Rshunt)
│   └── scope_switching_node.jpg                       # Oscilograma do nó de comutação (25 kHz)
└── simulation/
    └── buck_converter_projeto_malha_fechada.plecs     # Modelo PLECS em malha fechada com C-Script discreto
```

---

## Como Reproduzir / Consultar

1. **Simulação (PLECS 5.0+):** abrir [`simulation/buck_converter_projeto_malha_fechada.plecs`](./simulation/buck_converter_projeto_malha_fechada.plecs) para inspecionar o andar de potência, o bloco `C-Script` discreto (`Ts = 40 µs`) e os ensaios de degrau `9 V → 12 V`.
2. **Firmware (DAVE 4 + XMC4700 Relax Kit):** criar um projeto *DAVE CE* para o **XMC4700-F144x2048**, configurar `CLOCK_XMC4` (`144 MHz`), `PWM_0` (`CCU42.0` em `P3.0` com evento *Period Match* conectado ao trigger do `ADC_MEASUREMENT_0` em `P14.6`) conforme [`firmware/dave_config/`](./firmware/dave_config), substituir `main.c` por [`firmware/main.c`](./firmware/main.c) e gravar via J-Link.
3. **Interface em Tempo Real (Micrium µC/Probe):** ligar o XMC4700 Relax Kit via USB Debug (SEGGER J-Link), abrir [`gui/micrium_projeto_controlo_v3.wspx`](./gui/micrium_projeto_controlo_v3.wspx), associar o ficheiro `.elf` compilado e iniciar a execução (*Run*).
