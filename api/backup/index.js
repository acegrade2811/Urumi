const express = require("express");
const cors = require("cors");
const { exec } = require("child_process");
const { v4: uuidv4 } = require("uuid");

const app = express();
app.use(cors());
app.use(express.json());

let stores = [];
let clusterIP = null;
const NODEPORT = 32241;

/* =========================
   Utility: Run Shell Command
========================= */
function run(cmd) {
  return new Promise((resolve, reject) => {
    exec(cmd, { maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(stderr || error.message);
      } else {
        resolve(stdout);
      }
    });
  });
}

/* =========================
   Detect Traefik IP (Optimized for WSL2/K3s)
========================= */
async function detectClusterIP() {
  try {
    const nodeOutput = await run("kubectl get nodes -o json");
    const nodes = JSON.parse(nodeOutput).items;
    
    // Specifically look for the InternalIP of the WSL node
    clusterIP = nodes[0].status.addresses.find(
      a => a.type === "InternalIP"
    )?.address;

    if (!clusterIP) throw new Error("Internal IP not found");
    
    console.log("✅ Detected cluster IP:", clusterIP);
  } catch (err) {
    console.log("❌ Cluster IP detection failed. Falling back to 127.0.0.1");
    clusterIP = "127.0.0.1";
  }
}

/* =========================
   Apply Namespace Guardrails (Quota + LimitRange)
========================= */
async function applyNamespaceGuardrails(namespace) {
  // ResourceQuota: Restricts total usage in the namespace
  const quotaYaml = `
apiVersion: v1
kind: ResourceQuota
metadata:
  name: store-quota
  namespace: ${namespace}
spec:
  hard:
    requests.cpu: "2"
    requests.memory: 2Gi
    limits.cpu: "4"
    limits.memory: 4Gi
    pods: "10"
`;

  // LimitRange: Provides default CPU/Mem if the pod doesn't specify them.
  // This prevents the "must specify limits.cpu" error you encountered.
  const limitRangeYaml = `
apiVersion: v1
kind: LimitRange
metadata:
  name: store-limits
  namespace: ${namespace}
spec:
  limits:
  - default:
      cpu: "500m"
      memory: "512Mi"
    defaultRequest:
      cpu: "250m"
      memory: "256Mi"
    type: Container
`;

  await run(`echo '${quotaYaml}' | kubectl apply -f -`);
  await run(`echo '${limitRangeYaml}' | kubectl apply -f -`);
}

/* =========================
   Detect Store Status
========================= */
async function getStoreStatus(namespace) {
  try {
    const output = await run(`kubectl get pods -n ${namespace} -o json`);
    const pods = JSON.parse(output).items;

    if (!pods.length) return "Provisioning";

    const allReady = pods.every(
      p =>
        p.status.containerStatuses &&
        p.status.containerStatuses.every(c => c.ready)
    );

    return allReady ? "Ready" : "Provisioning";
  } catch {
    return "Failed";
  }
}

/* =========================
   Reconcile Cluster State
========================= */
async function reconcileClusterState() {
  try {
    const output = await run("kubectl get ns -o json");
    const namespaces = JSON.parse(output).items
      .map(ns => ns.metadata.name)
      .filter(name => name.startsWith("store-"));

    stores = stores.filter(s => namespaces.includes(s.id));

    for (const ns of namespaces) {
      const status = await getStoreStatus(ns);
      const cleanHost = `${ns}.${clusterIP}.nip.io`;

      const existing = stores.find(s => s.id === ns);

      if (!existing) {
        stores.push({
          id: ns,
          namespace: ns,
          host: `${cleanHost}:${NODEPORT}`,
          status,
          createdAt: new Date()
        });
      } else {
        existing.status = status;
        existing.host = `${cleanHost}:${NODEPORT}`;
      }
    }
  } catch (err) {
    console.log("Reconciliation error:", err);
  }
}

/* =========================
   Create Store
========================= */
app.post("/stores", async (req, res) => {
  const id = "store-" + uuidv4().slice(0, 6);
  const namespace = id;

  try {
    await run(`kubectl create namespace ${namespace}`);
    await applyNamespaceGuardrails(namespace);

    const cleanHost = `${id}.${clusterIP}.nip.io`;

    // Helm install using the domain without the port
    await run(
      `helm install ${id} ../helm/woo-store -n ${namespace} --set store.host=${cleanHost}`
    );

    const store = {
      id,
      namespace,
      host: `${cleanHost}:${NODEPORT}`,
      status: "Provisioning",
      createdAt: new Date()
    };

    stores.push(store);
    res.json(store);
  } catch (err) {
    console.log("Create failed:", err);
    res.status(500).json({ error: err });
  }
});

/* =========================
   Get Stores
========================= */
app.get("/stores", async (req, res) => {
  await reconcileClusterState();
  res.json(stores);
});

/* =========================
   Delete Store
========================= */
app.delete("/stores/:id", async (req, res) => {
  const id = req.params.id;

  try {
    await run(`helm uninstall ${id} -n ${id}`);
    await run(`kubectl delete namespace ${id}`);
    stores = stores.filter(s => s.id !== id);
    res.json({ message: "Deleted" });
  } catch (err) {
    res.status(500).json({ error: "Deletion failed" });
  }
});

/* =========================
   Server Start
========================= */
app.listen(4000, async () => {
  console.log("API running on port 4000");

  await detectClusterIP();
  await reconcileClusterState();

  setInterval(reconcileClusterState, 10000);
});
