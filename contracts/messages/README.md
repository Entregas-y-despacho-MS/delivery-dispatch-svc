# Contratos de mensajes (Pub/Sub)

JSON Schemas y ejemplos de los mensajes que Despachos intercambia con el ERP (Marketplace, Inventarios y Compras) y con el simulador de CRM sobre Google Cloud Pub/Sub. El catálogo de tópicos es la sección [Mapa tópico → archivos](#mapa-tópico--archivos) de este documento.

## Estructura

```text
contracts/messages/
├── README.md                          # este documento
├── envelope.schema.json               # sobre común (1.3) y definiciones reutilizables ($defs)
├── schemas/<topico>.schema.json       # un esquema por tópico
├── examples/<topico>.example.json     # un mensaje válido por tópico
├── examples/variants/<topico>.<caso>.example.json  # más mensajes válidos (opcional)
└── examples/invalid/<topico>.<caso>.invalid.json   # mensajes inválidos a propósito (opcional)
```

Un ejemplo inválido tiene la forma `{ description, expectedErrorPath, message }`. El verificador exige que `message` no valide **y** que uno de sus errores señale `expectedErrorPath` (esa ruta JSON Pointer o una debajo de ella): así se comprueba que el esquema rechaza el campo correcto y no falla por otro motivo.

El nombre de archivo es exactamente el nombre del tópico, por ejemplo `inventory.shipment.ready.schema.json`.

## Convenciones

| Aspecto | Regla |
|---|---|
| Dialecto | JSON Schema 2020-12. |
| Sobre | Todo mensaje lleva `messageId` (UUID v7), `type`, `schemaVersion`, `source`, `occurredAt` y `data`. |
| `type` | Cada esquema lo fija con `const` al nombre del tópico. |
| `schemaVersion` | Entero desde 1. Versiona el contenido de `data`, no el nombre del tópico. Todo cambio incompatible sube la versión. Cada esquema fija una versión (`const`) o, mientras la anterior siga admitida, una lista cerrada (`enum`); el ejemplo usa la más nueva. |
| Fechas | ISO-8601 en UTC con sufijo `Z` (`2026-10-07T14:03:00Z`). |
| Unidades | Peso en kilogramos (`...Kg`), medidas en centímetros (`...Cm`), coordenadas WGS84 (`latitude`, `longitude`). |
| Versión de registro | `data` lleva el ID original del registro, `updatedAt` y `recordVersion` creciente (idempotencia por versión). |
| Campos extra | `additionalProperties: false` en el sobre y en `data`: un campo no declarado invalida el mensaje. |
| Datos personales | Los mensajes salientes de estado no incluyen datos personales ni `tracking_token`. |

Un mensaje que no valida no crea ni modifica registros: se envía al tópico de mensajes rechazados (dead-letter) con el detalle del error.

## Definiciones compartidas

Se referencian con `$ref` a `envelope.schema.json#/$defs/<nombre>`:

`messageId`, `topic`, `schemaVersion`, `source`, `dateTimeUtc`, `recordVersion`, `entityId`, `trackingCode`, `geoPoint`, `package`, `evidencePolicy`, `evidenceRef`, `handlingCondition`.

`trackingCode` vive en el sobre para que ningún tópico dependa del esquema de otro.

## Cómo agregar o cambiar un tópico

1. Agregar la fila del tópico en [Mapa tópico → archivos](#mapa-tópico--archivos).
2. Crear `schemas/<topico>.schema.json` y `examples/<topico>.example.json`.
3. Si el cambio es incompatible con la versión vigente, subir `schemaVersion` en esquema y ejemplo.
4. Correr `npm run contracts:check` y `npm test`: el verificador compara el catálogo de este README, los esquemas, los ejemplos (válidos e inválidos) y los fixtures del simulador; `npm test` lo ejecuta antes de Vitest.

El catálogo y esta carpeta se mantienen sincronizados: un tópico está en la tabla de [Mapa tópico → archivos](#mapa-tópico--archivos) y tiene esquema y ejemplo, o no está en ninguno de los dos. El catálogo vive en este repositorio y no depende de ningún otro.

## Mapa tópico → archivos

Este es el catálogo de tópicos. Cada fila corresponde a `schemas/<tópico>.schema.json` y `examples/<tópico>.example.json`; el verificador lee las filas de esta sección (hasta el siguiente título de nivel 2).

**Mensajes que recibe Despachos**

| Tópico | Emisor (`source`) | Notas del contrato |
|---|---|---|
| `marketplace.sales_order.confirmed` | `marketplace` | `confirmedAt` obligatorio (D0). `deliveryAddress.location` opcional: sin coordenadas el despacho queda en `address_review`. Sin datos de pago. |
| `marketplace.sales_order.updated` | `marketplace` | Cada bloque enviado reemplaza completo al anterior; exige al menos un cambio. |
| `marketplace.sales_order.cancelled` | `marketplace` | `cancelledAt` obligatorio. |
| `inventory.shipment.ready` | `inventory` | `packages` con medidas (cm) y peso (kg). `physicallyPacked` opcional (por defecto `false`), no gobierna la salida. `evidencePolicy` opcional. |
| `inventory.shipment.updated` | `inventory` | `isReady: false` indica que el pedido deja de estar listo. |
| `inventory.shipment.cancelled` | `inventory` | Retiro cancelado por Almacén. |
| `inventory.return.requested` | `inventory` | RMA aprobado, con contacto y dirección de recojo. Versión 2 con `authorizationRequestId` obligatorio; la versión 1 sigue admitida sin correlación. |
| `inventory.return.authorization_rejected` | `inventory` | Rechazo de una solicitud de autorización, con `reasonCode`. Nunca crea recojo. |
| `inventory.return.cancelled` | `inventory` | Confirma la cancelación de un RMA aprobado; solo entonces se cancela la parada. |
| `inventory.receipt.confirmed` | `inventory` | `referenceType` (`rma` o `purchase_order`) y cantidades aceptadas, faltantes y dañadas. |
| `procurement.pickup.requested` | `procurement` | Crea un `supplier_pickup`; dirección, almacén y horario opcionales: si falta uno imprescindible, queda en `address_review`. Estimaciones en kg y m³; `transportConditions` admite condiciones especiales como fragilidad o temperatura. |
| `procurement.pickup.updated` | `procurement` | Cada bloque enviado reemplaza completo al anterior; exige al menos un cambio. Solo se aplica a despachos `pending`, `address_review` o `scheduled`; `transportConditions` reemplaza la lista anterior al enviarse. |
| `procurement.pickup.cancelled` | `procurement` | `cancelledAt` obligatorio. Solo cancela despachos `pending`, `address_review` o `scheduled`; cambios fuera de esos estados se registran y generan una alerta al coordinador. |
| `crm.delivery_complaint.opened` | `crm` | Simulador de CRM. `dispatchId` o `trackingCode` obligatorio (al menos uno). `reasonCode` es un patrón del catálogo de CRM. Sin datos personales. Ver «Reclamos de CRM» más abajo. |

**Mensajes que publica Despachos**

| Tópico | Destinatario | Notas del contrato |
|---|---|---|
| `dispatch.shipment.prepare_requested` | Inventarios | `recordVersion` obligatorio: una versión mayor reemplaza a la anterior. `departureDate` es una fecha calendario (`YYYY-MM-DD`). |
| `dispatch.shipment.departed` | Inventarios | Un mensaje por pedido: `departedAt`, `driverId` y `packageIds`. |
| `dispatch.pickup.scheduled` | Compras | `pickupWindow` en UTC; una reprogramación sube `recordVersion`. |
| `dispatch.sync.requested` | Marketplace / Inventarios | `entityType`: `sales_order` va a Marketplace y `shipment` va a Inventarios. Reintentos cada 15 minutos, máximo 3 por pedido. |
| `dispatch.transfer.status_changed` | Marketplace / Compras / Inventarios | Exactamente uno de `salesOrderId` o `purchaseOrderId`. `result` e `items` (solo ítems con diferencias) cuando lo origina una recepción de Almacén. Sin datos personales ni `tracking_token`. |
| `dispatch.transfer.incident_reported` | Marketplace / Compras | `reasonCode` del catálogo `incident_reasons` y `nextStep` decidido por Despacho. |
| `dispatch.delivery_complaint.received` | CRM (simulador) | Acuse de un reclamo persistido; `correlationMessageId` es el `messageId` del reclamo. |
| `dispatch.delivery_complaint.rejected` | CRM (simulador) | Acuse de rechazo con `rejectionCode` estable (enum cerrado). `field` solo con `schema_invalid`; `caseVersion` solo junto a `crmCaseId`. |
| `dispatch.delivery_complaint.updated` | CRM (simulador) | Estado vigente de un reclamo: investigación, decisión, autorización, recojo y recepción. Se ordena por `recordVersion`. |
| `dispatch.rma.authorization_requested` | Inventarios | Dictamen `request_RMA` de un reclamo (ES-45). `authorizationRequestId` es el `messageId`. Pide autorizar la devolución: no crea recojo, que nace después con `inventory.return.requested`. Versión 2 con `complaintId` y `evidenceRefs` obligatorios; la versión 1 no los admite. Sin datos personales. |
| `dispatch.return_authorization.cancel_requested` | Inventarios | Pide cancelar un RMA aprobado. La parada no se cancela hasta `inventory.return.cancelled`. |
| `dispatch.return_pickup.status_changed` | Inventarios | `planned`, `picked_up`, `pickup_failed`, `arrived` o `cancelled`; los dos últimos de fallo y cancelación exigen `reasonCode`. |
| `dispatch.return_pickup.exception_reported` | Inventarios | Bultos o cantidades distintos de los del RMA, con evidencia por referencia interna y el siguiente paso requerido. |

### Reclamos de CRM (`crm.delivery_complaint.*` / `dispatch.delivery_complaint.*`)

No hay integración con un CRM real: un simulador publica el reclamo y Despachos responde con un acuse asíncrono por Pub/Sub, nunca por HTTP.

- **Referencia al despacho.** `dispatchId` o `trackingCode`, al menos uno (el esquema lo exige). Si llegan los dos deben ser el mismo despacho; esa coincidencia la valida el consumidor (`dispatch_reference_mismatch`), no el esquema. `salesOrderId` solo ayuda a validar: si un pedido tiene varios despachos no elige ninguno (`dispatch_reference_ambiguous`).
- **Elegibilidad.** Se acepta si el despacho individual está `delivered`, aunque su lote siga `in_execution`. Consumir un reclamo no cambia el estado del despacho ni del lote.
- **Idempotencia.** `messageId` repetido: se repite el mismo `received`, sin crear otro caso. `(source, crmCaseId)` ya registrado o `caseVersion` menor o igual a la vigente: se ignora sin acuse y sin revertir el caso.
- **`received`** significa persistencia idempotente en Despachos, no confirmación comercial ni aprobación de RMA.
- **`rejectionCode`:**

  | Código | Cuándo |
  |---|---|
  | `schema_invalid` | El mensaje no cumple el esquema (además va a `crm.delivery_complaint.opened.dead-letter`). `field` señala el primer campo inválido. |
  | `dispatch_not_found` | La referencia no corresponde a ningún despacho. |
  | `dispatch_not_delivered` | El despacho existe pero no está `delivered`. |
  | `dispatch_reference_mismatch` | `dispatchId` y `trackingCode` llegan juntos y no son el mismo despacho. |
  | `dispatch_reference_ambiguous` | La referencia no resuelve una sola parada. |

- **Privacidad.** Ni el reclamo ni los acuses llevan datos personales, conversación comercial, credenciales ni evidencia binaria; la evidencia se consulta por referencia autorizada.

## Actualizaciones del reclamo a CRM (`dispatch.delivery_complaint.updated`)

Define el mensaje. **En el servicio (ST-299.2 y ST-299.3):** Despachos guarda cada estado en la outbox, en la misma transacción
que el cambio que lo produce (ver «Qué flujo emite cada estado»); el publicador lo envía después, con los reintentos de
«Publicación y entrega». Aún no hay consumidor simulado de CRM. El CRM es un simulador. Productor: Despachos.
Consumidor: CRM (simulado), que crea su suscripción y su dead-letter. Versión 1. Permisos: Despachos
`roles/pubsub.publisher` sobre el tópico; el consumidor `roles/pubsub.subscriber` sobre su suscripción. Si el broker no
responde se aplican los reintentos de «Publicación y entrega».

### Orden e idempotencia

- `recordVersion` es un contador de Despachos por reclamo (`complaintId`), creciente en cada actualización. CRM ignora
  uno menor o igual al ya aplicado y un `messageId` ya procesado. Puede haber saltos.
- `caseVersion` es la versión del caso en CRM que Despachos tenía aplicada. Correlaciona, **no ordena**: varios avisos
  comparten la misma. Por eso la unicidad de la salida debe ser por `(crmCaseId, recordVersion)`, no por
  `(crmCaseId, caseVersion, tipo)`, que descartaría todo aviso posterior de la misma versión.
- Cada mensaje trae el estado vigente, no una diferencia: aplicar el de mayor `recordVersion` basta.
- **Guarda en la outbox (ST-299.2).** `outbound_messages.crm_case_id` y `record_version` repiten esos dos campos del
  mensaje y llevan un índice único parcial `(crm_case_id, record_version)`: repetir la operación no genera una segunda
  salida lógica. El contador vive en `delivery_complaint_cases.outbound_record_version` y se sube bajo el bloqueo de fila
  del caso, así que dos cambios simultáneos reciben versiones consecutivas. Si el cambio se revierte, el contador y el
  aviso se revierten con él, así que Despachos asigna versiones consecutivas; el consumidor igual no debe depender de
  ello, porque el contrato admite saltos.
- **Error seguro.** Si el broker no responde, `outbound_messages.last_error` guarda la primera línea del error (máx. 500
  caracteres, sin traza ni contenido del mensaje).
- **Errores permanentes y reproceso (ST-299.3).** Si el broker rechaza el mensaje por algo que esperar no arregla (código gRPC
  `INVALID_ARGUMENT`, `NOT_FOUND`, `PERMISSION_DENIED`, `FAILED_PRECONDITION`, `UNIMPLEMENTED` o `UNAUTHENTICATED`: por ejemplo,
  el tópico no existe o falta el rol de publicador), el mensaje queda `failed` en el primer intento, con la alerta
  `outbound_message_failed` marcada `permanent`. Los errores de red, `UNAVAILABLE`, `DEADLINE_EXCEEDED` y similares siguen con los
  reintentos. Un mensaje `failed` (por esto o por agotar la ventana) lo vuelve a poner en cola un coordinador con
  `POST /outbound-messages/:messageId/requeue`, cuando la causa ya se corrigió: es **el mismo mensaje** (mismo `messageId` y
  payload), así que CRM no recibe un estado duplicado y, por `recordVersion`, uno que llegue tarde no revierte uno más nuevo.
  Si la causa sigue, el mensaje vuelve a `failed` en segundos. La acción queda en la auditoría administrativa
  (`outbound_message.requeued`). Cuando la misma causa dejó `failed` a muchos mensajes (un tópico creado tarde, un rol concedido
  tarde), `POST /outbound-messages/requeue` los reprocesa **por lote**: body opcional `type` (solo los de ese tópico) y `limit`
  (100 por defecto, 200 como máximo); toma los más antiguos primero, con las mismas garantías del reproceso individual, y responde
  `requeued`, `remaining` (cuántos `failed` quedan con ese filtro: repetir la llamada mientras sea mayor que 0) y la lista. Sin
  ningún `failed` responde 200 con `requeued: 0`. Se audita con la misma acción (`operation: batch`).

### Qué flujo emite cada estado

| `status` | Lo emite | Cuándo (misma transacción que el cambio) |
|---|---|---|
| `under_investigation` | `ComplaintCaseCommandsService.startInvestigation` (ES-45) | al iniciar la investigación |
| `no_return_required`, `not_confirmed`, `authorization_pending` | `ComplaintCaseCommandsService.issueVerdict` (ES-45) | al dictaminar (`request_RMA` da `authorization_pending`) |
| `authorization_approved`, `authorization_rejected`, `pickup_cancelled` | `RmaAuthorizationService` (ST-308.3) | al aplicar la decisión de Inventarios |
| `pickup_planned` | `RouteBatchFinalApprovalService` | cuando el coordinador confirma la ruta que incluye el recojo (pasa de `pickup_scheduled` a `assigned`) |
| `picked_up` | `ReturnPickupService.registerCollection` | cuando el chofer registra el retiro; `changedAt` es el instante del dispositivo |
| `pickup_failed` | `DispatchIncidentsAppService` (incidencia, con causal) o `DispatchStatusService` (`not_delivered`, sin causal) | cuando el chofer reporta una incidencia en un recojo de reclamo en tránsito, o lo marca `not_delivered`; las dos rutas se excluyen (cada una saca al recojo de `in_transit`), así que sale un solo aviso |
| `receipt_complete`, `receipt_with_differences`, `receipt_rejected` | `WarehouseReceiptIntakeService` | al aplicar `inventory.receipt.confirmed` de un RMA con reclamo; `changedAt` es `receivedAt` |

- **Un recojo que no viene de un reclamo** (un RMA anterior al flujo con caso) no genera avisos: solo se publican los de un RMA
  con autorización `approved`. Una recepción repetida, una corrección, una huérfana o la de una orden de compra tampoco.
- **`reasonCode` de `pickup_failed`.** La incidencia (`POST /dispatches/:id/incidents`, la del formulario de la app) es la que
  lleva causal: se usa su código con los guiones como guion bajo (`INC-CUST-ABSENT` → `INC_CUST_ABSENT`) y `changedAt` es el
  instante del dispositivo. Un `not_delivered` directo no trae causal: se toma la del último incidente del recojo si lo hubiera y,
  si no, `PICKUP_NOT_COLLECTED` (también cuando el código no cumple el patrón del contrato). El aviso no se corrige después.
- **Orden de bloqueo.** Todo flujo que informa a CRM bloquea primero la fila del caso y luego la ruta y el despacho, el mismo
  orden de los consumidores de ST-308.3, para evitar abrazos mortales. La única excepción es un recojo que entra al lote
  después de que la aprobación final leyó los casos: su caso se bloquea sin esperar (`NOWAIT`) y, si alguien lo tiene, la
  aprobación se rechaza (409 `DISPATCH_VERSION_CONFLICT`) para repetirse.

### Estados públicos

| `status` | Origen del cambio | Además de los campos fijos |
|---|---|---|
| `under_investigation` | la investigación se inició | — |
| `no_return_required` | dictamen sin devolución | — |
| `not_confirmed` | dictamen de reclamo no confirmado | — |
| `authorization_pending` | dictamen `request_RMA` | — |
| `authorization_approved` | `inventory.return.requested` v2 | `rmaId`, `pickupDispatchId` (se emite solo con la primera aprobación; una versión posterior del RMA no genera otro aviso) |
| `authorization_rejected` | `inventory.return.authorization_rejected` | `reasonCode` |
| `pickup_planned` | el recojo quedó planificado (la ruta que lo incluye se confirmó) | `rmaId`, `pickupDispatchId` |
| `picked_up` | la devolución se retiró | `rmaId`, `pickupDispatchId` |
| `pickup_failed` | el retiro no se pudo hacer | `rmaId`, `pickupDispatchId`, `reasonCode` (la de la incidencia reportada, o `PICKUP_NOT_COLLECTED` si el chofer marcó `not_delivered`) |
| `pickup_cancelled` | `inventory.return.cancelled` aplicado | `rmaId`, `reasonCode`; `pickupDispatchId` salvo que la cancelación llegara antes que la aprobación (no hay recojo) |
| `receipt_complete` | `inventory.receipt.confirmed` con `complete` | `rmaId`, `receiptId`; `pickupDispatchId` si está correlacionado |
| `receipt_with_differences` | … con `with_differences` | igual |
| `receipt_rejected` | … con `rejected` | igual |

`rmaId`, `pickupDispatchId` y `receiptId` no se admiten antes de la aprobación; `receiptId` solo en la recepción;
`reasonCode` solo en los tres estados que lo exigen. Los estados internos (`received`, `assigned`) no se publican.

### Campos: quién los produce y quién es su dueño

| Campo | Dueño del dato | Lo pone en el mensaje |
|---|---|---|
| `messageId`, `type`, `schemaVersion`, `source`, `occurredAt` | Despachos | la salida de Despachos |
| `crmCaseId` | CRM | Despachos, copiado del reclamo recibido |
| `caseVersion` | CRM | Despachos, la última que aplicó |
| `complaintId`, `dispatchId` | Despachos | Despachos |
| `recordVersion` | Despachos | Despachos, al registrar cada actualización |
| `status` | Despachos (traducción pública) | Despachos, según la tabla anterior |
| `changedAt` | Despachos | Despachos |
| `reasonCode` | Inventarios en rechazo y cancelación; Despachos (reparto) en el recojo fallido | Despachos |
| `rmaId`, `receiptId` | Inventarios | Despachos, de sus mensajes correlacionados |
| `pickupDispatchId` | Despachos | Despachos |

No viajan datos personales, texto libre (causal o hallazgos del dictamen), datos comerciales, tokens, evidencia ni sus
enlaces: `additionalProperties: false` lo impone.

## Devolución con autorización de Inventarios (RMA)

Inventarios es el único que aprueba o rechaza una devolución. Estos contratos están definidos y validados con los
ejemplos; **definir un contrato no implica que Despachos ya lo emita o lo consuma** (ver la columna «En el servicio»).
No hay interoperabilidad real confirmada con el Inventarios de otro equipo.

### Productor, consumidor, versión y fallos

| Tópico | Produce → consume | Versión | Si no se puede entregar o procesar | En el servicio |
|---|---|---|---|---|
| `dispatch.rma.authorization_requested` | Despachos → Inventarios | 1 y 2 | outbox | se emite en versión 2, con `complaintId` y `evidenceRefs` (ST-308.2); la 1 solo queda para mensajes ya encolados |
| `inventory.return.requested` | Inventarios → Despachos | 1 y 2 | `inventory.return.requested.dead-letter` | se consume (ST-308.3): la v2 se correlaciona con el reclamo por `authorizationRequestId` y crea la parada la primera vez; una `recordVersion` mayor actualiza esa misma parada (una parada en lote o en curso solo alerta al coordinador); la v1 solo sirve a RMA sin reclamo. Se rechaza al dead-letter la autorización desconocida o ya rechazada y la correlación ambigua |
| `inventory.return.authorization_rejected` | Inventarios → Despachos | 1 | `inventory.return.authorization_rejected.dead-letter` | se consume (ST-308.3): guarda el rechazo en el reclamo y avisa a CRM; nunca crea recojo. Una solicitud desconocida o ya aprobada va al dead-letter; una versión repetida o atrasada no cambia nada |
| `dispatch.return_authorization.cancel_requested` | Despachos → Inventarios | 1 | outbox | se emite (ST-308.4) con `POST /pickup-orders/:id/cancel-request` (coordinador) sobre el recojo de un RMA aprobado con reclamo: el caso queda `cancel_pending` y la parada **no** se cancela hasta `inventory.return.cancelled`. El `cancellationRequestId` es el `messageId`; la versión es 1 (una solicitud por caso). Pedirla dos veces no envía otra. Un recojo sin reclamo se cancela directo con `PATCH /pickup-orders/:id/cancel` |
| `inventory.return.cancelled` | Inventarios → Despachos | 1 | `inventory.return.cancelled.dead-letter` | se consume (ST-308.3): cancela la parada si no ha salido (`pickup_scheduled`, `address_review`, `in_planning`, o `assigned` en un lote que no salió; sale del lote con actor de sistema) y, si está en la calle o terminada, la deja y alerta al coordinador (ST-308.4). En ambos casos marca el reclamo como cancelado (`cancel_pending` también) y avisa a CRM; si Despachos había pedido la cancelación, el `cancellationRequestId` debe ser el del caso. Comparte la secuencia de `recordVersion` de `inventory.return.requested`. Un RMA sin parada va al dead-letter |
| `dispatch.return_pickup.status_changed` | Despachos → Inventarios | 1 | outbox | se emite (ST-308.4) con los cinco estados, siempre en la transacción del cambio y con o sin reclamo: `planned` al confirmar la ruta (aprobación final), `picked_up` al registrar el cobro, `pickup_failed` al marcar `not_delivered` o reportar una incidencia (`reasonCode` = la causal de la última incidencia, o `PICKUP_NOT_COLLECTED`), `arrived` al registrar la llegada (**reemplaza** a `dispatch.transfer.status_changed` para los recojos de devolución) y `cancelled` al cancelar el coordinador un recojo con RMA (`COORD_CANCELLED`) o al confirmar Inventarios la cancelación (su `reasonCode`). Un recojo registrado a mano no se informa. La `recordVersion` es una secuencia por recojo (`dispatches.return_pickup_record_version`), compartida con `exception_reported` |
| `dispatch.return_pickup.exception_reported` | Despachos → Inventarios | 1 | outbox | se emite (ST-308.4) con `POST /dispatches/:id/return-pickup/exception` (repartidor): registra la incidencia y encola el mensaje en la misma transacción, con ítems esperados y observados, referencias de evidencia y `nextStep`. El recojo no cambia de estado; los coordinadores reciben la alerta. Idempotente por `eventId` |
| `inventory.receipt.confirmed` | Inventarios → Despachos | 1 | `inventory.receipt.confirmed.dead-letter` | se consume |

- **Outbox** (mensajes de Despachos): reintentos de «Publicación y entrega»; vencidos, o ante un rechazo permanente del
  broker (el tópico no existe, falta el rol), el mensaje queda `failed` con alerta, y un coordinador lo reprocesa con
  `POST /outbound-messages/:messageId/requeue` (o, si son muchos, `POST /outbound-messages/requeue` por lote) cuando la causa se
  corrige. La suscripción y su dead-letter los crea quien consume.
- **Dead-letter** (mensajes de Inventarios): el que no cumple el esquema va ahí con el detalle; el que falla al
  procesarse se reintenta y, agotadas las entregas de la suscripción (5 en el entorno local), también.
- Para un tópico sin consumidor, el entorno local crea la suscripción y los mensajes quedan retenidos sin procesar.

### Permisos (mínimos, en Pub/Sub)

| Quién | Permiso |
|---|---|
| Quien produce el tópico | `roles/pubsub.publisher` sobre ese tópico |
| Quien consume | `roles/pubsub.subscriber` sobre su suscripción |
| Agente de servicio de Pub/Sub, en suscripciones con dead-letter | `publisher` sobre el dead-letter y `subscriber` sobre la suscripción de origen |

Nadie publica en los tópicos del otro. La asignación en el proyecto real de GCP no está verificada.

### Identificadores y versiones

| Campo | Regla |
|---|---|
| `authorizationRequestId` | `messageId` de la solicitud. Inventarios lo devuelve en el rechazo y en la aprobación v2. |
| `complaintId`, `crmCaseId`, `dispatchId` | El reclamo y el despacho **entregado** reclamado. |
| `rmaId` | Lo asigna Inventarios. |
| `pickupDispatchId` | La orden de recojo en Despachos, distinta de `dispatchId`. |
| Correlación en mensajes del recojo | `authorizationRequestId`, `complaintId`, `crmCaseId` y `dispatchId` van los cuatro (RMA nacido de un reclamo) o ninguno. En la solicitud de cancelación son obligatorios. |

Cada `recordVersion` es creciente dentro de su secuencia; se ignora uno menor o igual al ya procesado y un
`messageId` repetido no repite efectos.

| Secuencia | Se cuenta por | Mensajes |
|---|---|---|
| Decisión | `authorizationRequestId` | `authorization_rejected` |
| RMA (la asigna Inventarios) | `rmaId` | `inventory.return.requested` e `inventory.return.cancelled` |
| Recepción | `receiptId` | `inventory.receipt.confirmed` |
| Solicitud de cancelación | `rmaId` | `cancel_requested` |
| Recojo (la asigna Despachos) | `pickupDispatchId` | `status_changed` y `exception_reported` |

### Casos y mensajes

| Caso | Mensajes |
|---|---|
| Aprobación | `inventory.return.requested` v2 |
| Rechazo | `inventory.return.authorization_rejected`; no hay recojo |
| Recojo fallido (cliente ausente, etc.) | `status_changed` con `pickup_failed` y `reasonCode`; el RMA sigue abierto |
| Discrepancia de bultos o cantidades | `exception_reported`; no se marca `picked_up` |
| Actualización | `inventory.return.requested` con `recordVersion` mayor, sobre la misma parada |
| Cancelación | `cancel_requested`, y se cancela solo al llegar `inventory.return.cancelled` |
| Recepción en Almacén | `inventory.receipt.confirmed` con `referenceType: rma` (en minúsculas) y `referenceId: rmaId` |

### Diferencias con el nombre o el estado pedidos

- La solicitud se llama `dispatch.rma.authorization_requested`, no `dispatch.return_authorization.requested`: el nombre
  ya estaba en uso cuando se definió el resto del contrato.
- La solicitud pasó a la versión 2 (ST-308.2): `complaintId` y `evidenceRefs` son obligatorios y la versión 1 no los
  admite, como la aprobación v1/v2. `evidenceRefs` son los ids de la evidencia de entrega del despacho (foto y firma,
  hasta 20; vacío si no hay), nunca URL, OTP, nombre ni documento del receptor. Los hallazgos de la investigación no
  salen en el mensaje: solo la causal del dictamen.

## Publicación y entrega

La tarea `incomplete-order-recovery` revisa cada 15 minutos los pedidos pendientes que superaron
`incomplete_order_alert_minutes` (60 minutos por defecto). Solicita al origen faltante su registro
completo; si después del tercer intento el pedido continúa incompleto, emite el evento interno
`dispatch.change_requires_attention` con `changeType: incomplete_order` y el `salesOrderId`.

- **Entrega al menos una vez.** Despachos publica por una *outbox* y puede enviar el mismo `messageId` más de una vez (un reintento tras un fallo de confirmación, o una instancia que retoma un mensaje). Quien consume debe ignorar un `messageId` ya procesado y un `recordVersion` menor o igual al almacenado.
- **Reintentos de los mensajes salientes** (D-54 de `decisiones-planificacion-semiautomatica.md`): si el broker no responde, se reintenta tras 1 s, 2 s y 4 s y luego cada minuto, hasta 4 horas desde que se encoló. Al tercer fallo queda una alerta de demora en la auditoría técnica; vencidas las 4 horas, el mensaje queda `failed` con otra alerta y no se reintenta solo. Un rechazo permanente del broker (el tópico no existe, falta el rol de publicador) deja el mensaje `failed` en el primer intento. Un coordinador reprocesa un `failed` con `POST /outbound-messages/:messageId/requeue` una vez corregida la causa, o varios a la vez con `POST /outbound-messages/requeue` (`type` y `limit` opcionales).
- **Mensajes entrantes inválidos** van a `<tópico>.dead-letter` con `{ originalTopic, rejectedAt, errors, message }`. Si el emisor corrige el mensaje y lo reenvía con el **mismo** `messageId`, se procesa (el rechazo no «quema» el identificador).

## Decisiones de contrato

- **`handlingCondition` y `reasonCode` son patrones, no enums cerrados.** Sus catálogos pueden crecer en el origen; un valor nuevo no debe mandar el mensaje al dead-letter.
- **`evidencePolicy` sí es enum cerrado** y coincide con el `CHECK` de `dispatch.dispatches.evidence_policy`: `hand_delivery_standard`, `contactless_delivery`, `high_value_control`.
- **Resolución de `$ref`:** los esquemas se referencian por `$id` (`https://contracts.delivery-dispatch.local/messages/...`). Un validador debe registrar `envelope.schema.json` y todos los de `schemas/` antes de compilar. Son compatibles con `ajv` 2020-12 en modo `strict`.
- **Unidades:** además de kg y cm, las estimaciones de Compras usan metros cúbicos (`volumeM3`), igual que `vehicles.capacity_m3`.
