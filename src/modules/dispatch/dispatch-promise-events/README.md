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
funciones sin estado que reciben el `EntityManager`; no hay entidad ni servicio inyectable porque nada lee la tabla
desde la aplicación todavía. Solo se registran entregas (`delivery`).

Una operación nueva que cambie la ventana de una entrega ya aprobada, o que la cancele, tiene que llamar a estas
funciones: si no, la cohorte histórica queda incompleta.

La promesa que se mide sale de la vista `dispatch_measured_promises`.

## Limitaciones aceptadas

- **Un cambio hecho justo antes de vencer todavía mejora el indicador.** Todo cambio hecho hasta el fin de la promesa
  vigente la reemplaza, lo pida quien lo pida, también uno del coordinador minutos antes de vencer. El historial
  guarda quién lo hizo y cuándo (`requested_by`, `actor_user_id`, `effective_at`), así que se puede revisar.
- **`GET /reports/otd` todavía no usa este historial:** sigue midiendo la ventana vigente, así que una reprogramación
  posterior al vencimiento oculta ahí el incumplimiento. Lo resuelve el cálculo del OTD
  ([ES-390](https://joanmarceloriverossoria.atlassian.net/browse/ES-390), «ST-1.2» en la planificación).

**Despliegue:** requiere la migración 037 aplicada antes. Sin ella fallan la aprobación, las reprogramaciones y las
cancelaciones.
