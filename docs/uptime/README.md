# Medición de disponibilidad del backend (objetivo 99,5 %)

Mide el backend **desplegado**. Un resultado obtenido contra un entorno local solo sirve para probar la sonda: no es una
línea base. El healthz estático de la web no se usa.

## Estado

| Dato | Valor |
|---|---|
| Medición continua | **Sin activar** |
| Primer sondeo válido (inicio de la ventana) | — |
| Fecha mínima para evaluar el 99,5 % | primer sondeo válido + 30 días |

Actualizar esta tabla al activar la medición.

## Rutas del servicio

| Ruta | Qué dice | Qué revisa |
|---|---|---|
| `GET /api/health/live` | el proceso responde | nada |
| `GET /api/health/ready` | puede atender | base de datos |
| `GET /api/health` | estado general (la usa el `HEALTHCHECK` de Docker) | base de datos, memoria y disco |

## Sonda

- **Intervalo:** 5 minutos. **Tiempo de espera:** 10 s por petición. **Sin reintentos:** cada sondeo es una muestra.
- Consulta `ready`; si no está sana, también `live`. Si el servicio no contesta nada, consulta una dirección ajena
  (`https://www.gstatic.com/generate_204`) para saber si el que no tiene red es el monitor.
- Corre fuera del servidor medido: si corriera dentro, no podría registrar la caída del servidor.

| `status` | `cause` | Significado |
|---|---|---|
| `available` | — | `ready` respondió 200 con `status: ok` |
| `interrupted` | `database` | el servicio contesta y dice que la base está caída |
| `interrupted` | `not_ready` | 503 por otra comprobación y `live` responde 200 |
| `interrupted` | `service_error` | respuesta de error o inesperada (incluye el 502 del proxy sin backend) |
| `interrupted` | `service_unreachable` | no contesta y el monitor sí tiene red |
| `monitor` | `monitor_network` | no contesta y el monitor tampoco tiene red |
| `monitor` | `monitor_request_rejected` | redirección (no se sigue), 401, 404 o 429: la sonda está mal configurada o fue limitada |

Cada muestra es una línea JSON: `at` (UTC), `status`, `cause`, `readyStatus`, `liveStatus`, `durationMs`, `target`. No se
guardan cuerpos, cabeceras ni mensajes de error, y se rechaza una URL con usuario, contraseña o parámetros.

La sonda solo ve el servicio desde fuera: una caída del DNS, del certificado o de la red del servidor aparece como
`service_unreachable`. Los cortes más cortos que el intervalo pueden no registrarse.

## Cálculo

- La ventana móvil son los últimos 30 días y nunca empieza antes del **primer sondeo válido** (el primero que no es
  `monitor`).
- Cada muestra vale hasta la siguiente, como máximo el intervalo más 60 s de tolerancia.
- **Minutos elegibles** = minutos de la ventana − exclusiones aprobadas.
- **Sin observar** = elegibles − disponibles − interrumpidos (huecos y fallos del monitor). No cuentan como caída ni
  como disponibilidad.
- `availabilityPercent` = disponibles / (disponibles + interrumpidos). Siempre se lee junto a `coveragePercent`
  (cuánto de lo elegible se observó).
- `verdict`:
  - `not_started`: no hay sondeo válido.
  - `pending`: no pasaron 30 días. **No se declara el 99,5 %.**
  - `met`: se cumple aun contando como caído todo lo no observado.
  - `not_met`: no se cumple aun contando como disponible todo lo no observado.
  - `inconclusive`: el resultado depende de lo que no se observó.

El 99,5 % de 30 días deja 216 minutos (3 h 36 min) de interrupción.

## Exclusiones

[`exclusions.json`](exclusions.json) es la lista, hoy vacía. Solo se aplican las que tienen `approvedBy`, y toda
exclusión aprobada necesita motivo. Cada cambio queda en el historial de Git.

```json
[{ "from": "2027-01-10T02:00:00Z", "to": "2027-01-10T02:30:00Z", "reason": "Actualización programada", "approvedBy": "nombre de quien aprueba" }]
```

## Programación (GitHub Actions)

`.github/workflows/uptime.yml` ejecuta la sonda y guarda cada muestra en la rama `uptime-data`
(`samples/AAAA-MM.jsonl`). Para activarla:

1. El archivo del workflow debe estar en la rama por defecto (`main`): GitHub no ejecuta horarios desde otra rama.
2. Los scripts deben estar en `dev` (o en la rama indicada en la variable `UPTIME_SCRIPT_REF`).
3. El servidor debe tener las rutas `live` y `ready` desplegadas.
4. En *Settings → Secrets and variables → Actions → Variables*, crear `UPTIME_BASE_URL` con la URL terminada en `/api`.
   Mientras el servidor no tenga las rutas nuevas, se pueden usar `UPTIME_READY_PATH=/health` y esa elección debe
   anotarse aquí, igual que la fecha en que se cambie.
5. Ejecutar el workflow a mano una vez (*Run workflow*), comprobar la muestra y anotar el inicio en «Estado».

**Limitaciones:** GitHub puede atrasar o saltar ejecuciones programadas, sobre todo con mucha carga; ese tiempo sale como
sin observar y puede dejar el resultado en `inconclusive`. Revisar `coveragePercent` en los primeros días: si es bajo,
programar el mismo `probe.mjs` con `cron` en otra máquina siempre encendida. En repositorios públicos GitHub desactiva
los horarios tras 60 días sin actividad. La rama `uptime-data` es pública, como el repositorio.

Para detener la medición, borrar la variable `UPTIME_BASE_URL`.

## Informe y evidencia exportable

```bash
git fetch origin uptime-data
mkdir -p /tmp/uptime && git archive origin/uptime-data samples | tar -x -C /tmp/uptime
node scripts/uptime/report.mjs /tmp/uptime/samples/*.jsonl --exclusions docs/uptime/exclusions.json --csv /tmp/uptime/muestras.csv
```

## Probar en local

```bash
UPTIME_BASE_URL=http://localhost:3000/api UPTIME_OUTPUT=/tmp/uptime-local.jsonl node scripts/uptime/probe.mjs
```

```bash
node scripts/uptime/report.mjs /tmp/uptime-local.jsonl
```
