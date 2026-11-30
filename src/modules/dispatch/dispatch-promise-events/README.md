# dispatch-promise-events

Historial de lo prometido en cada entrega (`dispatch_promise_events`, migración 037 de `delivery-dispatch-db`; su
`DICTIONARY.md` y su README tienen las columnas, las reglas y lo que no se pudo reconstruir). No expone endpoints.

## Dónde se registra

| Operación | Función | `source` |
|---|---|---|
| Aprobación de promesas del lote | `recordPromise` | `approval` |
| Reprogramación del coordinador | `keepReplacedPromise` antes y `recordPromise` después | `coordinator_reschedule` |
| Reprogramación del cliente | las mismas | `customer_reschedule` |
| Parada aprobada cuya hora se mueve (cliente que entra en la ruta o inserción del plan) | `recordRouteShifts` | `route_shift` |
| Cancelación del coordinador | `recordPromiseCancellation` | `coordinator_cancellation` |
| Cancelación del pedido de origen | `recordPromiseCancellation` | `order_cancellation` |

Todas corren en la transacción de la operación: el cambio y su historial se guardan o se deshacen juntos. Son
funciones sin estado que reciben el `EntityManager`; no hay entidad ni servicio inyectable porque la tabla
la lee el OTD (`src/app/delivery-promise/`) por SQL, no por una entidad. Solo se registran entregas (`delivery`).

Una operación nueva que cambie la ventana de una entrega ya aprobada, o que la cancele, tiene que llamar a estas
funciones: si no, la cohorte histórica queda incompleta.

La promesa que se mide sale de la vista `dispatch_measured_promises`.

## Limitaciones aceptadas

- **Un cambio hecho justo antes de vencer todavía mejora el indicador.** Todo cambio hecho hasta el fin de la promesa
  vigente la reemplaza, lo pida quien lo pida, también uno del coordinador minutos antes de vencer. El historial
  guarda quién lo hizo y cuándo (`requested_by`, `actor_user_id`, `effective_at`), así que se puede revisar.
- **El historial ya se lee:** desde ST-383.2, `GET /reports/otd?basis=promise` (y `/trend`, `/breakdown`, `/cases`, módulo
  `src/app/delivery-promise/`) mide la promesa de la vista `dispatch_measured_promises`, así que una reprogramación posterior
  al vencimiento ya no oculta el incumplimiento. Las entregas notificadas sin historial dejan la tasa en N/D
  (`history_coverage_incomplete`).

**Despliegue:** requiere la migración 037 aplicada antes. Sin ella fallan la aprobación, las reprogramaciones y las
cancelaciones.
