import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Ajv2020Module from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';

/**
 * Contratos de mensajería: un esquema y un ejemplo por tópico del catálogo, que es la sección
 * «Mapa tópico → archivos» de contracts/messages/README.md.
 */

const ROOT = resolve(import.meta.dirname, '../..');
const CONTRACTS = resolve(ROOT, 'contracts/messages');
const SCHEMAS_DIR = resolve(CONTRACTS, 'schemas');
const EXAMPLES_DIR = resolve(CONTRACTS, 'examples');
const CATALOG_PATH = resolve(CONTRACTS, 'README.md');
const CATALOG_SECTION = '## Mapa tópico → archivos';

const Ajv2020 = (Ajv2020Module as any).default ?? Ajv2020Module;
const addFormats = (addFormatsModule as any).default ?? addFormatsModule;

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const topicsIn = (dir: string, suffix: string): string[] =>
  readdirSync(dir)
    .filter((file) => file.endsWith(suffix))
    .map((file) => file.slice(0, -suffix.length))
    .sort();

const schemaTopics = topicsIn(SCHEMAS_DIR, '.schema.json');
const exampleTopics = topicsIn(EXAMPLES_DIR, '.example.json');

const ajv = new Ajv2020({ strict: true, allErrors: true });
addFormats(ajv);
const envelope = readJson(resolve(CONTRACTS, 'envelope.schema.json'));
ajv.addSchema(envelope);
for (const topic of schemaTopics) {
  ajv.addSchema(readJson(resolve(SCHEMAS_DIR, `${topic}.schema.json`)));
}

const example = (topic: string) =>
  readJson(resolve(EXAMPLES_DIR, `${topic}.example.json`));
const validate = (topic: string, message: unknown): boolean => {
  const schema = readJson(resolve(SCHEMAS_DIR, `${topic}.schema.json`));
  return ajv.getSchema(schema.$id)!(message) as boolean;
};
const mutated = (topic: string, change: (message: any) => void) => {
  const message = structuredClone(example(topic));
  change(message);
  return message;
};

/** Tópicos listados en las tablas de la sección del catálogo del README. */
const catalogTopics = (path: string): string[] => {
  const text = readFileSync(path, 'utf8');
  const start = text.indexOf(CATALOG_SECTION);
  if (start < 0) throw new Error(`No se encontró la sección del catálogo en ${path}`);
  const next = text.indexOf('\n## ', start + CATALOG_SECTION.length);
  const section = text.slice(start, next < 0 ? undefined : next);
  const topics = [...section.matchAll(/^\| `([a-z_]+\.[a-z_]+\.[a-z_]+)` \|/gm)]
    .map((match) => match[1])
    .sort();
  return topics;
};

describe('contratos de mensajes: carpeta contracts/messages', () => {
  it('tiene un esquema y un ejemplo por tópico, sin archivos huérfanos', () => {
    expect(schemaTopics.length).toBeGreaterThan(0);
    expect(exampleTopics).toEqual(schemaTopics);
  });

  describe.each(schemaTopics)('%s', (topic) => {
    const schema = readJson(resolve(SCHEMAS_DIR, `${topic}.schema.json`));

    it('fija type, source y schemaVersion del sobre', () => {
      expect(schema.properties.type.const).toBe(topic);
      expect(schema.properties.source.const).toEqual(expect.any(String));
      // One fixed version, or a closed list while an older one is still accepted.
      const { const: only, enum: list } = schema.properties.schemaVersion;
      const versions: unknown[] = list ?? [only];
      expect(versions.length).toBeGreaterThan(0);
      for (const version of versions) {
        expect(Number.isInteger(version)).toBe(true);
        expect(version as number).toBeGreaterThanOrEqual(1);
      }
      expect(example(topic).schemaVersion).toBe(Math.max(...(versions as number[])));
    });

    it('prohíbe campos no declarados en data', () => {
      const data = schema.$defs.data;
      expect(data.additionalProperties).toBe(false);
    });

    it('su ejemplo es un mensaje válido de ese tópico', () => {
      const message = example(topic);
      expect(message.type).toBe(topic);
      const schemaFn = ajv.getSchema(schema.$id)!;
      const ok = schemaFn(message);
      expect(schemaFn.errors ?? []).toEqual([]);
      expect(ok).toBe(true);
    });
  });
});

describe('contratos de mensajes: sincronía con el catálogo del README', () => {
  it('cada tópico del catálogo tiene esquema y ejemplo, y viceversa', () => {
    const catalog = catalogTopics(CATALOG_PATH);
    expect(catalog.length).toBeGreaterThan(0);
    expect(schemaTopics).toEqual(catalog);
    expect(exampleTopics).toEqual(catalog);
  });
});

describe('contratos de mensajes: reglas de negocio', () => {
  it('marketplace.sales_order.confirmed exige confirmedAt', () => {
    const message = mutated('marketplace.sales_order.confirmed', (m) => {
      delete m.data.confirmedAt;
    });
    expect(validate('marketplace.sales_order.confirmed', message)).toBe(false);
  });

  it('marketplace.sales_order.confirmed no admite datos de pago', () => {
    const message = mutated('marketplace.sales_order.confirmed', (m) => {
      m.data.paymentMethod = 'card';
    });
    expect(validate('marketplace.sales_order.confirmed', message)).toBe(false);
  });

  it('marketplace.sales_order.confirmed acepta una dirección sin coordenadas', () => {
    const message = mutated('marketplace.sales_order.confirmed', (m) => {
      delete m.data.deliveryAddress.location;
    });
    expect(validate('marketplace.sales_order.confirmed', message)).toBe(true);
  });

  it('rechaza fechas que no están en UTC', () => {
    const message = mutated('marketplace.sales_order.confirmed', (m) => {
      m.occurredAt = '2026-10-07T09:40:00-04:00';
    });
    expect(validate('marketplace.sales_order.confirmed', message)).toBe(false);
  });

  it('rechaza un messageId que no es UUID v7', () => {
    const message = mutated('inventory.shipment.ready', (m) => {
      m.messageId = '0192f1e2-7c3a-4b41-9a1e-5d2f0c8e4a10';
    });
    expect(validate('inventory.shipment.ready', message)).toBe(false);
  });

  it('inventory.shipment.ready acepta physicallyPacked ausente', () => {
    const message = mutated('inventory.shipment.ready', (m) => {
      delete m.data.physicallyPacked;
    });
    expect(validate('inventory.shipment.ready', message)).toBe(true);
  });

  it('inventory.shipment.ready rechaza physicallyPacked no booleano', () => {
    const message = mutated('inventory.shipment.ready', (m) => {
      m.data.physicallyPacked = 'si';
    });
    expect(validate('inventory.shipment.ready', message)).toBe(false);
  });

  it('inventory.shipment.ready rechaza evidencePolicy fuera del enum', () => {
    const message = mutated('inventory.shipment.ready', (m) => {
      m.data.evidencePolicy = 'firma_simple';
    });
    expect(validate('inventory.shipment.ready', message)).toBe(false);
  });

  it.each(['hand_delivery_standard', 'contactless_delivery', 'high_value_control'])(
    'inventory.shipment.ready acepta evidencePolicy %s',
    (policy) => {
      const message = mutated('inventory.shipment.ready', (m) => {
        m.data.evidencePolicy = policy;
      });
      expect(validate('inventory.shipment.ready', message)).toBe(true);
    },
  );

  it('inventory.shipment.ready rechaza bultos vacíos o con peso no positivo', () => {
    const empty = mutated('inventory.shipment.ready', (m) => {
      m.data.packages = [];
    });
    const zeroWeight = mutated('inventory.shipment.ready', (m) => {
      m.data.packages[0].grossWeightKg = 0;
    });
    expect(validate('inventory.shipment.ready', empty)).toBe(false);
    expect(validate('inventory.shipment.ready', zeroWeight)).toBe(false);
  });

  it('rechaza un source que no corresponde al tópico', () => {
    const message = mutated('inventory.shipment.ready', (m) => {
      m.source = 'marketplace';
    });
    expect(validate('inventory.shipment.ready', message)).toBe(false);
  });

  it('procurement.pickup.requested acepta la solicitud sin dirección, destino ni horario', () => {
    const message = mutated('procurement.pickup.requested', (m) => {
      delete m.data.pickupAddress;
      delete m.data.warehouseId;
      delete m.data.pickupWindow;
    });
    expect(validate('procurement.pickup.requested', message)).toBe(true);
  });

  it('procurement pickup accepts open-ended transport condition labels', () => {
    const requested = mutated('procurement.pickup.requested', (m) => {
      m.data.transportConditions = ['fragilidad', 'temperatura controlada'];
    });
    const updated = mutated('procurement.pickup.updated', (m) => {
      m.data.transportConditions = ['mantener seco'];
    });
    expect(validate('procurement.pickup.requested', requested)).toBe(true);
    expect(validate('procurement.pickup.updated', updated)).toBe(true);
  });

  it.each([
    'marketplace.sales_order.updated',
    'procurement.pickup.updated',
  ])('%s rechaza un cambio sin ningún campo modificado', (topic) => {
    const message = mutated(topic, (m) => {
      const { recordVersion, updatedAt } = m.data;
      const idKey = topic.startsWith('marketplace') ? 'salesOrderId' : 'purchaseOrderId';
      m.data = { [idKey]: m.data[idKey], recordVersion, updatedAt };
    });
    expect(validate(topic, message)).toBe(false);
  });

  it('dispatch.shipment.prepare_requested exige recordVersion y fecha de salida ISO', () => {
    const noVersion = mutated('dispatch.shipment.prepare_requested', (m) => {
      delete m.data.recordVersion;
    });
    const badDate = mutated('dispatch.shipment.prepare_requested', (m) => {
      m.data.departureDate = '09/10/2026';
    });
    expect(validate('dispatch.shipment.prepare_requested', noVersion)).toBe(false);
    expect(validate('dispatch.shipment.prepare_requested', badDate)).toBe(false);
  });

  describe('dispatch.transfer.status_changed', () => {
    const topic = 'dispatch.transfer.status_changed';

    it('no admite datos personales ni tracking_token', () => {
      const personal = mutated(topic, (m) => {
        m.data.recipientName = 'María Fernández';
      });
      const token = mutated(topic, (m) => {
        m.data.tracking_token = 'abc123';
      });
      expect(validate(topic, personal)).toBe(false);
      expect(validate(topic, token)).toBe(false);
    });

    it('acepta el mensaje sin reasonCode', () => {
      const message = mutated(topic, (m) => {
        delete m.data.reasonCode;
      });
      expect(validate(topic, message)).toBe(true);
    });

    it.each(['delivered', 'not_delivered', 'incident', 'returned', 'cancelled'])(
      'acepta el estado de resultado %s',
      (status) => {
        const message = mutated(topic, (m) => {
          m.data.status = status;
        });
        expect(validate(topic, message)).toBe(true);
      },
    );

    it('rechaza un estado que no se informa al ERP', () => {
      const message = mutated(topic, (m) => {
        m.data.status = 'in_transit';
      });
      expect(validate(topic, message)).toBe(false);
    });

    it('exige exactamente uno entre salesOrderId y purchaseOrderId', () => {
      const both = mutated(topic, (m) => {
        m.data.purchaseOrderId = 'PO-2026-000087';
      });
      const none = mutated(topic, (m) => {
        delete m.data.salesOrderId;
      });
      const purchase = mutated(topic, (m) => {
        delete m.data.salesOrderId;
        m.data.purchaseOrderId = 'PO-2026-000087';
      });
      expect(validate(topic, both)).toBe(false);
      expect(validate(topic, none)).toBe(false);
      expect(validate(topic, purchase)).toBe(true);
    });

    it('rechaza un trackingCode con formato inválido', () => {
      const message = mutated(topic, (m) => {
        m.data.trackingCode = 'DSP-26-1';
      });
      expect(validate(topic, message)).toBe(false);
    });

    describe('resultado de la recepción en Almacén (ST-240.3)', () => {
      const purchaseWithReceipt = (change: (data: any) => void = () => {}) =>
        mutated(topic, (m) => {
          delete m.data.salesOrderId;
          m.data.purchaseOrderId = 'PO-2026-000087';
          m.data.status = 'incident';
          m.data.result = 'with_differences';
          m.data.items = [{ itemCode: 'SKU-1', acceptedQuantity: 8, missingQuantity: 2, damagedQuantity: 0, detail: 'Faltan 2' }];
          change(m.data);
        });

      it('acepta result con ítems con diferencias, por itemCode o packageId', () => {
        expect(validate(topic, purchaseWithReceipt())).toBe(true);
        expect(validate(topic, purchaseWithReceipt((d) => {
          d.items = [{ packageId: 41, acceptedQuantity: 0, missingQuantity: 0, damagedQuantity: 3 }];
        }))).toBe(true);
      });

      it('acepta result sin ítems (recepción completa)', () => {
        expect(validate(topic, purchaseWithReceipt((d) => {
          d.status = 'delivered';
          d.result = 'complete';
          delete d.items;
        }))).toBe(true);
      });

      it('rechaza items sin result, un result desconocido y un ítem sin identificar o con ambos identificadores', () => {
        expect(validate(topic, purchaseWithReceipt((d) => { delete d.result; }))).toBe(false);
        expect(validate(topic, purchaseWithReceipt((d) => { d.result = 'partial'; }))).toBe(false);
        expect(validate(topic, purchaseWithReceipt((d) => { delete d.items[0].itemCode; }))).toBe(false);
        expect(validate(topic, purchaseWithReceipt((d) => { d.items[0].packageId = 41; }))).toBe(false);
      });

      it('rechaza campos extra dentro de un ítem', () => {
        expect(validate(topic, purchaseWithReceipt((d) => { d.items[0].supplierName = 'ACME'; }))).toBe(false);
      });
    });
  });

  describe('dispatch.delivery_complaint.rejected', () => {
    const topic = 'dispatch.delivery_complaint.rejected';

    it('acepta field junto a schema_invalid y el acuse sin crmCaseId ni caseVersion', () => {
      const withField = mutated(topic, (m) => {
        m.data.rejectionCode = 'schema_invalid';
        m.data.field = '/data/affectedItems';
      });
      const anonymous = mutated(topic, (m) => {
        delete m.data.crmCaseId;
        delete m.data.caseVersion;
      });
      expect(validate(topic, withField)).toBe(true);
      expect(validate(topic, anonymous)).toBe(true);
    });
  });

  it('dispatch.sync.requested limita los intentos a 3', () => {
    const fourth = mutated('dispatch.sync.requested', (m) => {
      m.data.attempt = 4;
    });
    expect(validate('dispatch.sync.requested', fourth)).toBe(false);
  });

  // ST-308.1: contract between Dispatch and Inventory for returns.
  describe('devolución con autorización de Inventarios (ST-308.1)', () => {
    const correlation = ['authorizationRequestId', 'complaintId', 'crmCaseId', 'dispatchId'];

    it('la aprobación admite la versión 1 sin solicitud y exige la solicitud en la versión 2', () => {
      const topic = 'inventory.return.requested';
      const legacy = mutated(topic, (m) => {
        m.schemaVersion = 1;
        delete m.data.authorizationRequestId;
      });
      expect(validate(topic, legacy)).toBe(true);
      expect(validate(topic, example(topic))).toBe(true);
      expect(validate(topic, mutated(topic, (m) => { delete m.data.authorizationRequestId; }))).toBe(false);
      expect(validate(topic, mutated(topic, (m) => { m.schemaVersion = 1; }))).toBe(false);
      expect(validate(topic, mutated(topic, (m) => { m.data.authorizationRequestId = 'req-1'; }))).toBe(false);
    });

    it('una actualización es la misma aprobación con una versión de registro mayor', () => {
      const topic = 'inventory.return.requested';
      const update = mutated(topic, (m) => {
        m.data.recordVersion += 1;
        m.data.pickupAddress.line = 'Dirección corregida';
      });
      expect(validate(topic, update)).toBe(true);
    });

    it('la aprobación correlacionada y el rechazo responden a la solicitud del ejemplo', () => {
      const id = example('dispatch.rma.authorization_requested').data.authorizationRequestId;
      expect(example('inventory.return.requested').data.authorizationRequestId).toBe(id);
      expect(example('inventory.return.authorization_rejected').data.authorizationRequestId).toBe(id);
    });

    // ST-308.2: version 2 is what Dispatch emits; version 1 stays valid only for messages already queued.
    describe('dispatch.rma.authorization_requested (ST-308.2)', () => {
      const topic = 'dispatch.rma.authorization_requested';
      const legacy = (change: (m: any) => void = () => {}) => mutated(topic, (m) => {
        m.schemaVersion = 1;
        delete m.data.complaintId;
        delete m.data.evidenceRefs;
        change(m);
      });

      it('la versión 2 exige el reclamo y las referencias de evidencia, aunque la lista vaya vacía', () => {
        expect(validate(topic, example(topic))).toBe(true);
        expect(example(topic).schemaVersion).toBe(2);
        expect(validate(topic, mutated(topic, (m) => { m.data.evidenceRefs = []; }))).toBe(true);
        expect(validate(topic, mutated(topic, (m) => { delete m.data.complaintId; }))).toBe(false);
        expect(validate(topic, mutated(topic, (m) => { delete m.data.evidenceRefs; }))).toBe(false);
        expect(validate(topic, mutated(topic, (m) => { m.data.complaintId = 0; }))).toBe(false);
      });

      it('la versión 1 sigue válida sin los campos nuevos y no admite los de la versión 2', () => {
        expect(validate(topic, legacy())).toBe(true);
        expect(validate(topic, legacy((m) => { m.data.complaintId = 57; }))).toBe(false);
        expect(validate(topic, legacy((m) => { m.data.evidenceRefs = []; }))).toBe(false);
        expect(validate(topic, mutated(topic, (m) => { m.schemaVersion = 3; }))).toBe(false);
      });

      it('admite referencias opacas, no URL, rutas ni contenido', () => {
        expect(validate(topic, mutated(topic, (m) => { m.data.evidenceRefs = ['evidence:7f3a2c91', '019a9a1c-2d4e-7a10-8b3f-5c6d7e8f9a01']; }))).toBe(true);
        for (const bad of ['https://host/a.jpg', '/uploads/a.jpg', 'foto uno', 'data:image/png;base64,AAAA']) {
          expect(validate(topic, mutated(topic, (m) => { m.data.evidenceRefs = [bad]; }))).toBe(false);
        }
      });

      it('limita las referencias a 20 y no admite repetidas', () => {
        const refs = (n: number) => Array.from({ length: n }, (_, i) => `evidence-${i}`);
        expect(validate(topic, mutated(topic, (m) => { m.data.evidenceRefs = refs(20); }))).toBe(true);
        expect(validate(topic, mutated(topic, (m) => { m.data.evidenceRefs = refs(21); }))).toBe(false);
        expect(validate(topic, mutated(topic, (m) => { m.data.evidenceRefs = ['a', 'a']; }))).toBe(false);
      });

      it('no admite datos del cliente ni el contenido de la investigación', () => {
        for (const key of ['customerName', 'phone', 'email', 'address', 'findings', 'trackingToken']) {
          expect(validate(topic, mutated(topic, (m) => { m.data[key] = 'x'; }))).toBe(false);
        }
      });
    });

    it('la recepción de un RMA se correlaciona por referenceType rma y referenceId', () => {
      const topic = 'inventory.receipt.confirmed';
      for (const result of ['complete', 'with_differences', 'rejected']) {
        expect(validate(topic, mutated(topic, (m) => {
          m.data.referenceType = 'rma';
          m.data.referenceId = 'RMA-2026-000341';
          m.data.result = result;
        }))).toBe(true);
      }
    });

    describe.each(['dispatch.return_pickup.status_changed', 'dispatch.return_pickup.exception_reported'])('%s', (topic) => {
      it('lleva la correlación del reclamo completa o ninguna', () => {
        expect(validate(topic, mutated(topic, (m) => { for (const key of correlation) delete m.data[key]; }))).toBe(true);
        for (const key of correlation) {
          expect(validate(topic, mutated(topic, (m) => { delete m.data[key]; }))).toBe(false);
        }
      });

      it('exige RMA, recojo y versión, y no admite datos personales', () => {
        for (const key of ['rmaId', 'pickupDispatchId', 'recordVersion']) {
          expect(validate(topic, mutated(topic, (m) => { delete m.data[key]; }))).toBe(false);
        }
        expect(validate(topic, mutated(topic, (m) => { m.data.contactPhone = '+59170000000'; }))).toBe(false);
      });
    });

    it.each([['planned', false], ['picked_up', false], ['arrived', false], ['pickup_failed', true], ['cancelled', true]])(
      'el estado %s exige causal: %s',
      (status, needsReason) => {
        const topic = 'dispatch.return_pickup.status_changed';
        const without = mutated(topic, (m) => { m.data.status = status; delete m.data.reasonCode; });
        expect(validate(topic, without)).toBe(!needsReason);
        expect(validate(topic, mutated(topic, (m) => { m.data.status = status; }))).toBe(true);
      },
    );

    it('una discrepancia necesita ítems con cantidades esperadas y observadas', () => {
      const topic = 'dispatch.return_pickup.exception_reported';
      expect(validate(topic, mutated(topic, (m) => { m.data.items = []; }))).toBe(false);
      expect(validate(topic, mutated(topic, (m) => { delete m.data.items[0].observedQuantity; }))).toBe(false);
      expect(validate(topic, mutated(topic, (m) => { m.data.items[0].observedQuantity = -1; }))).toBe(false);
      expect(validate(topic, mutated(topic, (m) => { m.data.nextStep = 'continue'; }))).toBe(false);
    });

    it('pedir una cancelación y confirmarla son mensajes distintos y de distinto emisor', () => {
      const request = 'dispatch.return_authorization.cancel_requested';
      for (const key of [...correlation, 'cancellationRequestId', 'rmaId', 'recordVersion', 'reasonCode']) {
        expect(validate(request, mutated(request, (m) => { delete m.data[key]; }))).toBe(false);
      }
      const confirm = 'inventory.return.cancelled';
      expect(validate(confirm, mutated(confirm, (m) => { m.source = 'dispatch'; }))).toBe(false);
      expect(validate(confirm, mutated(confirm, (m) => { delete m.data.cancellationRequestId; delete m.data.authorizationRequestId; }))).toBe(true);
    });
  });

  // ST-299.1: operational update of a complaint, from Dispatch to the simulated CRM.
  describe('dispatch.delivery_complaint.updated (ST-299.1)', () => {
    const topic = 'dispatch.delivery_complaint.updated';
    const preRma = ['under_investigation', 'no_return_required', 'not_confirmed', 'authorization_pending', 'authorization_rejected'];
    const pickup = ['pickup_planned', 'picked_up', 'pickup_failed', 'pickup_cancelled'];
    const receipt = ['receipt_complete', 'receipt_with_differences', 'receipt_rejected'];
    const withReason = ['authorization_rejected', 'pickup_failed', 'pickup_cancelled'];
    const all = [...preRma, 'authorization_approved', ...pickup, ...receipt];
    const fixed = ['crmCaseId', 'complaintId', 'dispatchId', 'caseVersion', 'recordVersion', 'status', 'changedAt'];

    // The smallest valid message of each status.
    const minimal = (status: string) => mutated(topic, (m) => {
      for (const key of ['rmaId', 'pickupDispatchId', 'receiptId', 'reasonCode']) delete m.data[key];
      m.data.status = status;
      if (!preRma.includes(status)) m.data.rmaId = 'RMA-2026-000341';
      if (pickup.includes(status)) m.data.pickupDispatchId = 913;
      if (receipt.includes(status)) m.data.receiptId = 'REC-2026-000118';
      if (withReason.includes(status)) m.data.reasonCode = 'SOME_REASON';
    });
    const ok = (status: string, change: (data: any) => void) => {
      const message = minimal(status);
      change(message.data);
      return validate(topic, message);
    };

    it('publica exactamente los estados acordados', () => {
      const schema = readJson(resolve(SCHEMAS_DIR, `${topic}.schema.json`));
      expect([...schema.$defs.publicStatus.enum].sort()).toEqual([...all].sort());
    });

    it.each(all)('%s: su forma mínima es válida y exige los campos fijos', (status) => {
      expect(validate(topic, minimal(status))).toBe(true);
      for (const key of fixed) expect(ok(status, (d) => { delete d[key]; })).toBe(false);
    });

    it.each(all)('%s: la causal va solo y siempre en los estados que la exigen', (status) => {
      if (withReason.includes(status)) expect(ok(status, (d) => { delete d.reasonCode; })).toBe(false);
      else expect(ok(status, (d) => { d.reasonCode = 'SOME_REASON'; })).toBe(false);
    });

    it.each(preRma)('%s: no admite rmaId, pickupDispatchId ni receiptId', (status) => {
      expect(ok(status, (d) => { d.rmaId = 'RMA-1'; })).toBe(false);
      expect(ok(status, (d) => { d.pickupDispatchId = 913; })).toBe(false);
      expect(ok(status, (d) => { d.receiptId = 'REC-1'; })).toBe(false);
    });

    it('la aprobación exige rmaId, admite el recojo si existe y no admite recepción', () => {
      expect(ok('authorization_approved', (d) => { delete d.rmaId; })).toBe(false);
      expect(ok('authorization_approved', (d) => { d.pickupDispatchId = 913; })).toBe(true);
      expect(ok('authorization_approved', (d) => { d.receiptId = 'REC-1'; })).toBe(false);
    });

    it.each(pickup.filter((status) => status !== 'pickup_cancelled'))('%s: exige RMA y recojo, y no admite recepción', (status) => {
      expect(ok(status, (d) => { delete d.rmaId; })).toBe(false);
      expect(ok(status, (d) => { delete d.pickupDispatchId; })).toBe(false);
      expect(ok(status, (d) => { d.receiptId = 'REC-1'; })).toBe(false);
    });

    it('pickup_cancelled exige RMA, admite que no haya recojo (cancelación antes de la aprobación) y no admite recepción', () => {
      expect(ok('pickup_cancelled', (d) => { delete d.rmaId; })).toBe(false);
      expect(ok('pickup_cancelled', (d) => { delete d.pickupDispatchId; })).toBe(true);
      expect(ok('pickup_cancelled', (d) => { d.receiptId = 'REC-1'; })).toBe(false);
    });

    it.each(receipt)('%s: exige RMA y receiptId; el recojo va si está correlacionado', (status) => {
      expect(ok(status, (d) => { delete d.rmaId; })).toBe(false);
      expect(ok(status, (d) => { delete d.receiptId; })).toBe(false);
      expect(ok(status, (d) => { d.pickupDispatchId = 913; })).toBe(true);
    });

    it.each(['contactName', 'contactPhone', 'email', 'pickupAddress', 'tracking_token', 'decisionReason', 'findings', 'evidenceUrl', 'evidenceRefs', 'amount', 'items'])(
      'no admite el campo %s',
      (field) => {
        expect(ok('receipt_complete', (d) => { d[field] = 'x'; })).toBe(false);
      },
    );

    it('rechaza estados internos, versiones no positivas y fechas con zona distinta de UTC', () => {
      for (const status of ['received', 'assigned', 'in_investigation', 'decided', 'request_RMA']) {
        expect(ok('under_investigation', (d) => { d.status = status; })).toBe(false);
      }
      expect(ok('under_investigation', (d) => { d.recordVersion = 0; })).toBe(false);
      expect(ok('under_investigation', (d) => { d.caseVersion = 0; })).toBe(false);
      expect(ok('under_investigation', (d) => { d.changedAt = '2026-11-22T11:30:00-04:00'; })).toBe(false);
    });

    it('las variantes muestran casos sin RMA y todas son mensajes válidos', () => {
      const dir = resolve(EXAMPLES_DIR, 'variants');
      const variants = readdirSync(dir).filter((file) => file.startsWith(`${topic}.`)).map((file) => readJson(resolve(dir, file)));
      expect(variants.length).toBeGreaterThanOrEqual(2);
      for (const message of variants) expect(validate(topic, message)).toBe(true);
      expect(variants.some((m) => m.data.status === 'no_return_required' && m.data.rmaId === undefined)).toBe(true);
      expect(example(topic).data.receiptId).toEqual(expect.any(String));
    });
  });
});
