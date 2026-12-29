# Firmware ATmega328P — Telemetria Automóvel LABSIS (v15)

Firmware da placa de telemetria (ATmega328P a 16 MHz, Arduino Nano V3, MPU6050, NEO-6M, BH1750, ESP8266).
Parte da versão 14, que não foi alterada.

## Novo na versão 15

- Mapeamento de eixos do MPU6050 (`MPU6050_Read_Raw` em `src/main.c`) ajustado para a orientação real na PCB V3, validado em estrada contra velocidade e rumo do GPS e compatível com `telemetry-core.cjs` (`X` lateral +Direita, `Y` longitudinal +Frente/-Travagem, `Z` vertical +Cima / `+gyroZ` curva à esquerda CCW):
  - `ax = +raw_ay`, `ay = +raw_az`, `az = +raw_ax`
  - `gx = +raw_gy`, `gy = +raw_gz`, `gz = +raw_gx`

## Novo na versão 14

- Removidos os campos `azMin`, `azMax`, `gxPk`, `gyPk`, `imuN`, `gpsAge` e `csErr`: nenhum era usado no
  simulador nem no painel. A linha fica cerca de 80 caracteres mais curta (20 %).
- O único campo a mais em relação à versão 10 é o `lux`, no fim. (A velocidade tem agora 3 casas decimais e fica
  vazia sem GPS, desde a versão 11.)
- As leituras falhadas do MPU6050 e as frases do GPS com erros continuam a ser rejeitadas; só deixam de ser
  contadas no JSON.
- Se for preciso detetar lombas pelos picos, usar a versão 13: a média de 200 ms esconde impactos curtos.

## Novo na versão 13

**Luminosidade do habitáculo (`lux`)**

| BH1750 | Arduino Nano |
|--------|--------------|
| VCC    | 5 V (módulo GY-302, que tem regulador) ou 3,3 V se o módulo não tiver |
| GND    | GND |
| SDA    | A4 (o mesmo barramento do MPU6050) |
| SCL    | A5 |
| ADDR   | GND (endereço 0x23) |

- A cada 200 ms lê a medição terminada e pede a seguinte. O programa nunca fica à espera do sensor.
- `lux` = valor lido / 1,2, em número inteiro, de 0 a 54613.
- Se o sensor não responder, o campo `lux` **não aparece** na linha (0 significa escuridão). Volta sozinho
  quando o sensor for ligado outra vez. O MPU6050 e o resto continuam a funcionar.

**Código mais simples de explicar, com o mesmo comportamento**

- O `main()` tem agora três passos: `gps_service()`, sensores a cada 5 ms e `report_service()`.
- O botão, a temperatura, o ADC e a configuração do GPS têm funções próprias.
- `parse_rmc()` corta a frase do GPS nas vírgulas; `send_ubx_wait_ack()` compara os últimos 10 bytes recebidos
  com a resposta esperada, em vez de uma máquina de 10 estados.
- A ventoinha usa uma fórmula em vez de uma lista de `if`. Única diferença: entre 28 e 29 °C o PWM é 528 em vez
  de 518 (1 %), para os degraus serem iguais.

## Recuperação do GPS (desde a versão 12)

Um NEO-6M que perde alimentação sozinho volta a 9600 bps, 1 Hz e com todas as frases NMEA. Até à versão 11 a
placa ficava com `status` = `V` até ser reiniciada.

1. **Deteção:** 3 s sem nenhuma frase NMEA com checksum certo **e** a receber bytes ilegíveis (o GPS está a
   falar, mas a outra velocidade). Um túnel não conta: o GPS continua a enviar RMC com `status` V.
2. **Pausa e pacote a 9600:** as linhas JSON param cerca de 1,1 s e sai um pacote de 30 bytes a 9600 bps a
   mandar o GPS passar para 115200. Se não resultar, repete de 10 em 10 s.
3. **Reconfiguração:** quando voltam frases válidas, são reenviados 5 Hz, modo automóvel, SBAS desligado, modo
   contínuo e o filtro de frases, um comando entre duas linhas JSON (cerca de 2 s no total).
4. **Verificação:** se depois disso o GPS ainda enviar `GGA`, `GLL`, `GSA`, `GSV` ou `VTG`, ou o RMC vier a
   menos de 5 Hz, a reconfiguração repete-se. Isto também apanha um 5 Hz que tenha falhado no arranque.

**O que acontece às linhas JSON**

| Situação | Linhas JSON |
|----------|-------------|
| GPS desligado, sem alimentação ou fio cortado | continuam a 5 Hz, sem pausas |
| GPS de volta a 9600 bps | **uma** linha só sai ao fim de ≈ 1,1 s; cobre o intervalo todo |
| Reconfiguração | continuam, sem pausas |

Nenhuma chave JSON mudou e `counter` não salta.

Estes comportamentos foram vistos numa simulação no PC (o `main.c` real contra um GPS modelado), não na placa.
Se, com o GPS sem alimentação, a linha RX do Nano apanhar ruído, a placa pode confundi-lo com um GPS a 9600 e
fazer a pausa de ≈ 1,1 s de 10 em 10 s.

**Porquê a pausa:** um recetor u-blox desliga a entrada série depois de mais de 100 erros de trama num segundo,
e as linhas a 115200 causam isso num GPS a 9600. Está
[documentado para o NEO-F10N](https://content.u-blox.com/sites/default/files/documents/NEO-F10N_IntegrationManual_UBXDOC-963802114-12193.pdf);
para o NEO-6M não foi confirmado. Sem a pausa, o pacote podia ser ignorado sempre.

**Por confirmar na placa:** os comandos a 115200 usam o mesmo envio por software que o arranque já usa quando o
GPS está a 115200. Se a seguir a um corte o campo `gps` só subir 1 por segundo, o GPS não os está a aceitar.

## O que mudou desde a versão 10

1. **I2C:** cada passo (START, endereço, escrita, leitura) verifica o estado em `TWSR`. Um MPU6050 ausente
   deixa de contar como amostra válida.
2. **Recuperação do sensor:** o barramento é libertado se o SDA ficar preso (até 9 pulsos de SCL e um STOP).
   Os registos `PWR_MGMT_1`, `CONFIG`, `GYRO_CONFIG` e `ACCEL_CONFIG` são verificados 1x por segundo e após 5
   leituras falhadas. Se estiverem errados, o sensor é reconfigurado sem bloquear o ciclo principal.
   São rejeitadas as amostras com aceleração exatamente (0, 0, 0) (sensor reiniciado, em repouso) e as que
   acabam em 8 bytes todos `0xFF` ou `0x00` (fio de dados solto ou em curto a meio da leitura).
3. **GPS perdido:** 1 s sem uma frase RMC válida → `status` = `V`, posição, velocidade e rumo limpos.
4. **Velocidade desconhecida:** sem fix, `"speed":""` (antes `"0.0"`).
5. **Precisão da velocidade:** km/h com 3 casas decimais (ex.: `"22.863"`). Abaixo de 1,2 km/h é `"0.000"`.
6. **Momento do envio:** a linha sai quando chega um RMC novo (mínimo 100 ms entre linhas). Sem GPS, a cada
   200 ms. Se um RMC atrasar, sai aos 250 ms com o fix anterior (vê-se porque `gps` não muda).
7. **Watchdog** de 2 s.
8. Removida a variável `temp_round_c`, que não era usada.

Também mudou: sem amostras válidas do MPU6050, a temperatura usa só o LM35 (antes entrava o valor do MPU,
que seria zero ou antigo).

## Campo JSON novo

`lux`, no fim do objeto: luminosidade do habitáculo, em lux. Ausente se o sensor não responder.
As chaves antigas, unidades, sinais e a ordem não mudaram.

Se o MPU6050 não responder, `accel*` e `gyro*` repetem os últimos valores válidos (zeros se nunca houve). Sinal de
avaria: `accelZ` a 0 desde o arranque, ou os seis valores exatamente iguais em muitas linhas seguidas.

## Node-RED e LABSIS

As alterações para receber o `lux` estão no ramo `feat/debrief-v2.3` do repositório
`daniel-af25/LABSIS-node-red-JSON`. Com o fluxo antigo nada se parte, mas o `lux` é ignorado.

A cadência passa a variar entre ≈ 100 e 250 ms (média ≈ 200 ms), com a exceção de ≈ 1,1 s quando o GPS é recuperado. O `timestamp` vem do GPS: sem GPS fica parado
no último valor (ou `"-"`), como já acontecia.

## ESP8266

Não precisa de alterações. Com `"speed":""`, o `parseFieldsForOLED` fica com uma *string* vazia (sem problema)
e o ecrã mostra `Speed:  km/h`. Com 3 decimais o texto ainda cabe no ecrã.

A linha mais longa possível tem **368 caracteres**. O limite real é a publicação MQTT:
**481 bytes** (`client.setBufferSize(512)` menos o cabeçalho e o nome do tópico). Sobram 113 bytes. Para
acrescentar muitos campos, aumentar `setBufferSize` no ESP8266 e `TX_BUF_SIZE` no Nano.

## Compilar e testar no PC

```powershell
pio run
```

```powershell
gcc -std=c11 -Wall -Wextra -Iinclude test/test_logic/test_logic.c -o $env:TEMP\test_logic.exe; & $env:TEMP\test_logic.exe
```

A lógica testada (checksum, velocidade, decisão de envio, comprimento da linha) está em
`include/telemetry_logic.h`, o mesmo ficheiro que o firmware usa.

## Testes de bancada

### Sensor de luz

- [ ] `lux` aparece no fim de cada linha, desce ao tapar o sensor e sobe com uma lanterna.
- [ ] Desligar o SDA ou o VCC do BH1750: `lux` desaparece, `accelZ` continua a variar e as linhas continuam a 5 Hz.
- [ ] Voltar a ligar: `lux` regressa em menos de 1 s, sem reiniciar a placa.

### Recuperação do GPS

- [ ] Depois de carregar no *reset* com o GPS ligado, `[GPS_DIAG]` mostra `clr=ACK_OK` (confirma que o envio por
      software a 115200 é aceite).
- [ ] **Tirar o VCC do GPS** durante 10 s: `status` = `V`, `speed` = `""`, linhas a 5 Hz sem pausas.
- [ ] **Voltar a ligar o VCC:** há uma única linha com ≈ 1,1 s de intervalo. Em poucos segundos
      voltam frases válidas, e `gps` volta a subir 1 por linha (5 Hz). O fix pode demorar mais (≈ 30 s sem
      bateria no módulo).
- [ ] **Corte curto** (menos de 1 s no VCC do GPS): recupera da mesma forma.
- [ ] Repetir o corte várias vezes, com durações diferentes.
- [ ] **Desligar só o fio TX do GPS** e voltar a ligar: sem pausa nas linhas.
- [ ] **Arrancar a placa sem GPS** e ligá-lo depois: fica configurado a 5 Hz.
- [ ] **Túnel / interior** durante vários minutos: nenhuma pausa e `gps` continua a subir.

### Restantes

- [ ] **Compilação:** `pio run` sem erros; RAM estática perto de 1100 de 2048 bytes (estimativa; na versão 12 eram ≈ 780,
      mas as variáveis do `main()` estavam na pilha e não entravam nesta conta).
- [ ] **Arranque:** aparece `[GPS_DIAG] ... link=OK` e depois linhas JSON a 5 Hz.
- [ ] **Parado, com GPS:** `speed` = `"0.000"`, `gps` sobe 1 por linha, `accelZ` ≈ 1000.
- [ ] **Desligar o IMU** (VCC, e noutra vez só o SDA ou o SCL): `accel*` e `gyro*` ficam parados no último valor, as linhas
      continuam e a temperatura mantém-se plausível.
- [ ] **Voltar a ligar o IMU:** `accel*` volta a variar em menos de 1 s, sem reiniciar a placa.
- [ ] **SDA à massa durante 2 s** e retirar: o IMU recupera sozinho.
- [ ] **Desligar o GPS** (fio TX do GPS): em ≈ 1 s `status` = `V`, `speed` = `""`, `lat`/`lon` = `0.0`;
      as linhas continuam a 5 Hz. Ao voltar a ligar, o fix regressa.
- [ ] **Quebra de alimentação do IMU** (tirar o VCC menos de 1 s): volta a dar valores com a escala certa.
- [ ] **Quebra de alimentação da placa:** volta a arrancar e o GPS é reconfigurado. `counter`, `trip`
      e `trip_seq` recomeçam em 0.
- [ ] **Watchdog** (opcional): pôr temporariamente `if (trip_flag) while (1);` no ciclo principal, carregar no
      botão e confirmar que a placa reinicia ao fim de 2 s e **arranca normalmente**. Com o *bootloader* antigo do Nano
      (o que se carrega com `board = nanoatmega328`) pode ficar em reinício contínuo; este projeto usa
      `nanoatmega328new`.
- [ ] **Interior / túnel:** `status` = `V` e `speed` = `""`, nunca `0.0`. Verificar o CSV e a telemetry-sim.
- [ ] **Na estrada:** linhas seguidas com o mesmo `gps` são raras.
