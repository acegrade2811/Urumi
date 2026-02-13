const express = require("express");
const cors = require("cors");
const { exec } = require("child_process");
const { v4: uuidv4 } = require("uuid");
const crypto = require("crypto");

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
      if (error) reject(stderr || error.message);
      else resolve(stdout);
    });
  });
}

/* =========================
   Detect Traefik IP (WSL2/K3s)
========================= */
async function detectClusterIP() {
  try {
    const nodeOutput = await run("kubectl get nodes -o json");
    const nodes = JSON.parse(nodeOutput).items;
    clusterIP = nodes[0].status.addresses.find(a => a.type === "InternalIP")?.address;
    console.log("✅ Detected cluster IP:", clusterIP);
  } catch (err) {
    clusterIP = "127.0.0.1";
  }
}

/* =========================
   Apply Isolation & Guardrails
========================= */
async function applyGuardrails(namespace) {
  const quotaYaml = `
apiVersion: v1
kind: ResourceQuota
metadata:
  name: store-quota
  namespace: ${namespace}
spec:
  hard:
    requests.cpu: "1"
    requests.memory: 1Gi
    limits.cpu: "2"
    limits.memory: 2Gi
    pods: "10"
`;

  const limitRangeYaml = `
apiVersion: v1
kind: LimitRange
metadata:
  name: store-limits
  namespace: ${namespace}
spec:
  limits:
  - default: { cpu: "500m", memory: "512Mi" }
    defaultRequest: { cpu: "200m", memory: "256Mi" }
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
    const allReady = pods.every(p => p.status.containerStatuses?.every(c => c.ready));
    return allReady ? "Ready" : "Provisioning";
  } catch { return "Failed"; }
}

/* =========================
   Reconcile Cluster State (Fixes Invalid Date)
========================= */
async function reconcileClusterState() {
  try {
    const output = await run("kubectl get ns -o json");
    const namespaces = JSON.parse(output).items
      .filter(ns => ns.metadata.name.startsWith("store-"));

    let activeStores = [];
    for (const ns of namespaces) {
      const name = ns.metadata.name;
      const status = await getStoreStatus(name);
      const host = `${name}.${clusterIP}.nip.io`;
      
      // Fixed: Pulling creation date from K8s metadata
      const rawDate = ns.metadata.creationTimestamp; 

      activeStores.push({ 
        id: name, 
        namespace: name, 
        host: `${host}:${NODEPORT}`, 
        status,
        createdAt: new Date(rawDate).toLocaleString() 
      });
    }
    stores = activeStores;
  } catch (err) { console.error("Reconciliation failed", err); }
}

/* =========================
   Provision Store
========================= */
app.post("/stores", async (req, res) => {
  const id = "store-" + uuidv4().slice(0, 6);
  // Requirement: No hardcoded secrets
  const dbPass = crypto.randomBytes(12).toString('hex'); 
  
  try {
    await run(`kubectl create namespace ${id}`);
    await applyGuardrails(id);
    const cleanHost = `${id}.${clusterIP}.nip.io`;
    
    // Deployment uses Helm with environment isolation
    await run(`helm install ${id} ../helm/woo-store -n ${id} \
      --set store.host=${cleanHost} \
      --set mysql.password=${dbPass}`);
    
    res.json({ id, host: `${cleanHost}:${NODEPORT}`, status: "Provisioning" });
  } catch (err) { res.status(500).json({ error: err }); }
});

app.get("/stores", async (req, res) => {
  await reconcileClusterState();
  res.json(stores);
});

app.delete("/stores/:id", async (req, res) => {
  try {
    // Clean Teardown: Safely removes all K8s resources
    await run(`helm uninstall ${req.params.id} -n ${req.params.id}`);
    await run(`kubectl delete namespace ${req.params.id}`);
    res.json({ message: "Deleted" });
  } catch (err) { res.status(500).json({ error: "Teardown failed" }); }
});

app.listen(4000, async () => {
  console.log("API Running on Port 4000");
  await detectClusterIP();
  setInterval(reconcileClusterState, 10000);
});
