import { describe, it, expect } from "vitest";
import { SimulationEngine } from "../simulation/SimulationEngine";
import { useSimulationStore } from "../../store/simulationStore";
import { useWorkflowStore } from "../../store/workflowStore";
import { DEMO_SCENARIOS } from "../../config/demoScenarios";
import type { CloudProject } from "../../types/workflow";

describe("SimulationEngine", () => {
  const createValidHaProject = (): CloudProject => ({
    id: "proj-ha",
    name: "HA Web App",
    resources: [
      { id: "fe1", name: "Frontend", type: "frontend", configuration: { name: "Client-App", framework: "react" } },
      { id: "lb1", name: "LoadBalancer", type: "load_balancer", configuration: { name: "Ingress-LB", algorithm: "round_robin" } },
      { id: "bk1", name: "Backend 1", type: "backend", configuration: { name: "API-Worker-1", runtime: "node" } },
      { id: "bk2", name: "Backend 2", type: "backend", configuration: { name: "API-Worker-2", runtime: "node" } },
      { id: "db1", name: "Database", type: "sql_database", configuration: { name: "Main-DB", type: "postgres", storage: "50GB" } }
    ],
    connections: [
      { id: "c1", source: "fe1", target: "lb1", type: "routes_to" },
      { id: "c2", source: "lb1", target: "bk1", type: "routes_to" },
      { id: "c3", source: "lb1", target: "bk2", type: "routes_to" },
      { id: "c4", source: "bk1", target: "db1", type: "uses" },
      { id: "c5", source: "bk2", target: "db1", type: "uses" }
    ]
  });

  it("should initialize in ready status for a valid project", () => {
    const project = createValidHaProject();
    const engine = new SimulationEngine(project);

    expect(engine.getStatus()).toBe("ready");
    const snapshot = engine.getSnapshot();
    expect(snapshot.resources["bk1"].state).toBe("pending");
    expect(snapshot.metrics.totalRequests).toBe(0);
    expect(snapshot.currentTick).toBe(0);
  });

  it("should reject an invalid circular dependency architecture", () => {
    const invalidProject: CloudProject = {
      id: "cycle-proj",
      name: "Cycle Project",
      resources: [
        { id: "n1", name: "Img", type: "image", configuration: { name: "img" } },
        { id: "n2", name: "Cnt", type: "container", configuration: { name: "cnt", image: "img" } }
      ],
      connections: [
        { id: "c1", source: "n1", target: "n2", type: "dependency" },
        { id: "c2", source: "n2", target: "n1", type: "dependency" } // cycle
      ]
    };

    const engine = new SimulationEngine(invalidProject);
    expect(engine.getStatus()).toBe("failed");
    const snapshot = engine.getSnapshot();
    expect(snapshot.errorMessage).toContain("circular");
  });

  it("should support step-by-step virtual clock progression", () => {
    const project = createValidHaProject();
    const engine = new SimulationEngine(project, { totalRequests: 2, requestIntervalTicks: 1 });

    expect(engine.getSnapshot().currentTick).toBe(0);

    const s1 = engine.step();
    expect(s1.currentTick).toBe(1);
    expect(s1.status).toBe("running");

    const s2 = engine.step();
    expect(s2.currentTick).toBe(2);
    expect(s2.events.length).toBeGreaterThan(0);
  });

  it("should correctly route requests using Round Robin", () => {
    const project = createValidHaProject();
    const engine = new SimulationEngine(project, {
      totalRequests: 4,
      requestIntervalTicks: 1,
      routingAlgorithm: "round_robin",
      processingTicksPerRequest: 2
    });

    // Run until completion or max 15 steps
    let steps = 0;
    while (engine.getStatus() !== "completed" && steps < 20) {
      engine.step();
      steps++;
    }

    const snapshot = engine.getSnapshot();
    expect(snapshot.status).toBe("completed");
    expect(snapshot.metrics.totalRequests).toBe(4);
    expect(snapshot.metrics.completedRequests).toBe(4);
    expect(snapshot.metrics.successRate).toBe(100);

    // Round Robin across 2 backends should balance 2 and 2
    const perBackend = snapshot.metrics.perBackendRequests;
    expect(perBackend["API-Worker-1"]).toBe(2);
    expect(perBackend["API-Worker-2"]).toBe(2);
  });

  it("should support dynamic failure injection and recovery", () => {
    const project = createValidHaProject();
    const engine = new SimulationEngine(project, {
      totalRequests: 6,
      requestIntervalTicks: 1,
      routingAlgorithm: "round_robin",
      processingTicksPerRequest: 3
    });

    // Step 2 ticks to start processing
    engine.step();
    engine.step();

    // Inject failure into Backend 1
    engine.injectFailure("bk1", "Hardware overheat fault");

    const sFailed = engine.getSnapshot();
    expect(sFailed.resources["bk1"].isFailed).toBe(true);
    expect(sFailed.resources["bk1"].state).toBe("unavailable");
    expect(sFailed.metrics.failureCount).toBe(1);

    // Step several more ticks: requests must be routed only to Backend 2
    for (let i = 0; i < 5; i++) {
      engine.step();
    }

    // Recover Backend 1
    engine.recoverResource("bk1");
    const sRecovered = engine.getSnapshot();
    expect(sRecovered.resources["bk1"].isFailed).toBe(false);
    expect(sRecovered.resources["bk1"].state).toBe("ready");
    expect(sRecovered.metrics.recoveryCount).toBe(1);

    // Run out remaining ticks
    for (let i = 0; i < 10; i++) {
      if (engine.getStatus() === "completed") break;
      engine.step();
    }

    const finalSnapshot = engine.getSnapshot();
    expect(finalSnapshot.events.some(e => e.type === "RESOURCE_FAILED")).toBe(true);
    expect(finalSnapshot.events.some(e => e.type === "RESOURCE_RECOVERED")).toBe(true);
  });

  it("should reset completely to initial state", () => {
    const project = createValidHaProject();
    const engine = new SimulationEngine(project, { totalRequests: 4 });

    // Step 5 times
    for (let i = 0; i < 5; i++) engine.step();
    expect(engine.getSnapshot().currentTick).toBe(5);

    // Reset
    const resetSnapshot = engine.reset();
    expect(resetSnapshot.status).toBe("ready");
    expect(resetSnapshot.currentTick).toBe(0);
    expect(resetSnapshot.metrics.totalRequests).toBe(0);
    expect(resetSnapshot.metrics.completedRequests).toBe(0);
    expect(resetSnapshot.resources["bk1"].activeRequests).toBe(0);
    expect(resetSnapshot.resources["bk1"].handledRequests).toBe(0);
  });

  it("should produce deterministic runs given identical inputs", () => {
    const project = createValidHaProject();
    const config = { totalRequests: 4, requestIntervalTicks: 1, routingAlgorithm: "round_robin" as const };

    const engineA = new SimulationEngine(project, config);
    const engineB = new SimulationEngine(project, config);

    for (let i = 0; i < 8; i++) {
      engineA.step();
      engineB.step();
    }

    const snapA = engineA.getSnapshot();
    const snapB = engineB.getSnapshot();

    expect(snapA.currentTick).toBe(snapB.currentTick);
    expect(snapA.metrics.totalRequests).toBe(snapB.metrics.totalRequests);
    expect(snapA.metrics.completedRequests).toBe(snapB.metrics.completedRequests);
    expect(snapA.events.map(e => e.type)).toEqual(snapB.events.map(e => e.type));
    expect(snapA.requests.map(r => r.targetNodeId)).toEqual(snapB.requests.map(r => r.targetNodeId));
  });

  describe("Autoscaling Integration", () => {
    it("should dynamically scale out when modeled utilization exceeds threshold", () => {
      const project = createValidHaProject();
      const engine = new SimulationEngine(project, {
        totalRequests: 12,
        requestIntervalTicks: 1,
        processingTicksPerRequest: 4,
        routingAlgorithm: "round_robin",
        autoscaling: {
          enabled: true,
          minReplicas: 2,
          initialReplicas: 2,
          maxReplicas: 5,
          scaleOutThreshold: 75,
          scaleInThreshold: 30,
          scaleOutCooldown: 2,
          scaleInCooldown: 4,
          modeledCapacityPerReplica: 2,
          startupDelayTicks: 0,
          scaleOutIncrement: 1,
          scaleInDecrement: 1
        }
      });

      // Step until scale out is triggered
      for (let i = 0; i < 6; i++) {
        engine.step();
      }

      const snap = engine.getSnapshot();
      expect(snap.autoscaling).toBeDefined();
      expect(snap.autoscaling?.scaleOutCount).toBeGreaterThan(0);
      expect(snap.autoscaling?.currentTotalReplicas).toBeGreaterThan(2);
      expect(snap.events.some(e => e.type === "SCALE_OUT_TRIGGERED")).toBe(true);

      // Check that virtual replicas exist and are routable
      const virtualReps = Object.values(snap.virtualReplicas || {});
      expect(virtualReps.length).toBeGreaterThan(2);
      expect(virtualReps.some(r => r.id.includes("-rep-"))).toBe(true);
    });

    it("should route traffic to newly ready virtual replicas", () => {
      const project = createValidHaProject();
      const engine = new SimulationEngine(project, {
        totalRequests: 16,
        requestIntervalTicks: 1,
        processingTicksPerRequest: 4,
        routingAlgorithm: "least_connections",
        autoscaling: {
          enabled: true,
          minReplicas: 2,
          initialReplicas: 2,
          maxReplicas: 4,
          scaleOutThreshold: 60,
          scaleInThreshold: 20,
          scaleOutCooldown: 1,
          scaleInCooldown: 4,
          modeledCapacityPerReplica: 2,
          startupDelayTicks: 0,
          scaleOutIncrement: 1,
          scaleInDecrement: 1
        }
      });

      // Run 10 ticks
      for (let i = 0; i < 10; i++) {
        engine.step();
      }

      const snap = engine.getSnapshot();
      // At least one request should have targeted a virtual replica (id with -rep-)
      const routedToVirtual = snap.requests.some(r => r.targetNodeId?.includes("-rep-"));
      expect(routedToVirtual).toBe(true);
    });

    it("should gracefully drain and remove replicas during scale-in", () => {
      const project = createValidHaProject();
      const engine = new SimulationEngine(project, {
        totalRequests: 4, // short workload
        requestIntervalTicks: 4, // slow arrival
        processingTicksPerRequest: 1,
        autoscaling: {
          enabled: true,
          minReplicas: 2,
          initialReplicas: 4, // starts with 4 replicas
          maxReplicas: 5,
          scaleOutThreshold: 80,
          scaleInThreshold: 35,
          scaleOutCooldown: 2,
          scaleInCooldown: 2,
          modeledCapacityPerReplica: 4,
          startupDelayTicks: 0,
          scaleOutIncrement: 1,
          scaleInDecrement: 1
        }
      });

      // Step multiple times under low load
      for (let i = 0; i < 10; i++) {
        engine.step();
      }

      const snap = engine.getSnapshot();
      expect(snap.autoscaling?.scaleInCount).toBeGreaterThan(0);
      expect(snap.autoscaling?.currentTotalReplicas).toBeLessThan(4);
      expect(snap.autoscaling?.currentTotalReplicas).toBeGreaterThanOrEqual(2);
      expect(snap.events.some(e => e.type === "SCALE_IN_TRIGGERED")).toBe(true);
    });

    it("should preserve fixed capacity when autoscaling is disabled", () => {
      const project = createValidHaProject();
      const engine = new SimulationEngine(project, {
        totalRequests: 16,
        requestIntervalTicks: 1,
        processingTicksPerRequest: 5,
        autoscaling: {
          enabled: false, // DISABLED
          minReplicas: 2,
          initialReplicas: 2,
          maxReplicas: 5,
          scaleOutThreshold: 50,
          scaleInThreshold: 20,
          scaleOutCooldown: 1,
          scaleInCooldown: 2,
          modeledCapacityPerReplica: 2,
          startupDelayTicks: 0,
          scaleOutIncrement: 1,
          scaleInDecrement: 1
        }
      });

      for (let i = 0; i < 10; i++) {
        engine.step();
      }

      const snap = engine.getSnapshot();
      expect(snap.autoscaling?.scaleOutCount).toBe(0);
      expect(snap.autoscaling?.currentTotalReplicas).toBe(2);
      expect(snap.events.some(e => e.type === "SCALE_OUT_TRIGGERED")).toBe(false);
    });

    it("should reset completely without mutating project snapshot or leaking replicas", () => {
      const project = createValidHaProject();
      const initialResourcesCount = project.resources.length;

      const engine = new SimulationEngine(project, {
        totalRequests: 10,
        requestIntervalTicks: 1,
        processingTicksPerRequest: 4,
        autoscaling: {
          enabled: true,
          minReplicas: 2,
          initialReplicas: 2,
          maxReplicas: 5,
          scaleOutThreshold: 60,
          scaleInThreshold: 20,
          scaleOutCooldown: 1,
          scaleInCooldown: 2,
          modeledCapacityPerReplica: 2,
          startupDelayTicks: 0,
          scaleOutIncrement: 1,
          scaleInDecrement: 1
        }
      });

      for (let i = 0; i < 6; i++) engine.step();
      expect(engine.getSnapshot().autoscaling?.scaleOutCount).toBeGreaterThan(0);

      // Reset
      const snap = engine.reset();
      expect(snap.currentTick).toBe(0);
      expect(snap.autoscaling?.currentTotalReplicas).toBe(2);
      expect(snap.autoscaling?.scaleOutCount).toBe(0);
      expect(snap.autoscaling?.scaleInCount).toBe(0);
      expect(project.resources.length).toBe(initialResourcesCount);
    });
  });

  describe("Cascading Failure & Custom Workflow Dependency Propagation", () => {
    const createKubernetesCustomWorkflow = (): CloudProject => ({
      id: "custom-k8s-workflow",
      name: "Custom Kubernetes App Stack",
      resources: [
        { id: "img1", name: "Image", type: "image", configuration: { name: "image-1", tag: "latest" } },
        { id: "cnt1", name: "Container", type: "container", configuration: { name: "container-1", image: "image-1", port: 8080 } },
        { id: "pod1", name: "Pod", type: "pod", configuration: { name: "pod-1", replicas: 1 } },
        { id: "svc1", name: "Service", type: "service", configuration: { name: "service-1", port: 80, targetPort: 8080 } },
        { id: "dep1", name: "Deployment", type: "deployment", configuration: { name: "deployment-1", replicas: 1, image: "image-1" } }
      ],
      connections: [
        { id: "c-img-cnt", source: "img1", target: "cnt1", type: "dependency" },
        { id: "c-cnt-pod", source: "cnt1", target: "pod1", type: "dependency" },
        { id: "c-svc-pod", source: "svc1", target: "pod1", type: "routes_to" },
        { id: "c-dep-pod", source: "dep1", target: "pod1", type: "manages" }
      ]
    });

    it("should cascade degradation from crashed container down to pod, service, and deployment", () => {
      const project = createKubernetesCustomWorkflow();
      const engine = new SimulationEngine(project, { totalRequests: 5 });

      // Step through all stages to complete initial boot
      for (let i = 0; i < 6; i++) {
        engine.step();
      }

      const initialSnap = engine.getSnapshot();
      expect(["completed", "ready", "running"]).toContain(initialSnap.resources["cnt1"].state);
      expect(["completed", "ready", "running"]).toContain(initialSnap.resources["pod1"].state);
      expect(["completed", "ready", "running"]).toContain(initialSnap.resources["svc1"].state);
      expect(["completed", "ready", "running"]).toContain(initialSnap.resources["dep1"].state);

      // Inject failure on container-1
      engine.injectFailure("cnt1", "OOMKilled - container crashed");

      const failedSnap = engine.getSnapshot();
      // 1. Container is directly failed
      expect(failedSnap.resources["cnt1"].isFailed).toBe(true);
      expect(failedSnap.resources["cnt1"].state).toBe("unavailable");

      // 2. Pod is degraded because its prerequisite container is dead
      expect(failedSnap.resources["pod1"].state).toBe("degraded");
      expect(failedSnap.resources["pod1"].failureReason).toContain("container-1");

      // 3. Service is degraded because all its backing endpoints (pod1) are dead
      expect(failedSnap.resources["svc1"].state).toBe("degraded");
      expect(failedSnap.resources["svc1"].failureReason).toContain("target endpoints");

      // 4. Deployment is degraded because its managed replica has crashed
      expect(failedSnap.resources["dep1"].state).toBe("degraded");
      expect(failedSnap.resources["dep1"].failureReason).toContain("pod-1");

      // 5. Upstream image remains ready
      expect(["completed", "ready"]).toContain(failedSnap.resources["img1"].state);

      // Check cascading events were emitted
      expect(failedSnap.events.some(e => e.type === "CASCADING_FAILURE" && e.resourceId === "pod1")).toBe(true);
      expect(failedSnap.events.some(e => e.type === "CASCADING_FAILURE" && e.resourceId === "svc1")).toBe(true);
      expect(failedSnap.events.some(e => e.type === "CASCADING_FAILURE" && e.resourceId === "dep1")).toBe(true);
    });

    it("should recover pod, service, and deployment back to ready when container is revived", () => {
      const project = createKubernetesCustomWorkflow();
      const engine = new SimulationEngine(project, { totalRequests: 5 });

      for (let i = 0; i < 6; i++) engine.step();

      // Crash container
      engine.injectFailure("cnt1", "Crash");
      expect(engine.getSnapshot().resources["pod1"].state).toBe("degraded");

      // Revive container
      engine.recoverResource("cnt1");

      const recoveredSnap = engine.getSnapshot();
      expect(recoveredSnap.resources["cnt1"].isFailed).toBe(false);
      expect(["completed", "ready"]).toContain(recoveredSnap.resources["cnt1"].state);

      // Pod, Service, and Deployment automatically restored to READY!
      expect(["completed", "ready"]).toContain(recoveredSnap.resources["pod1"].state);
      expect(recoveredSnap.resources["pod1"].failureReason).toBeUndefined();

      expect(["completed", "ready"]).toContain(recoveredSnap.resources["svc1"].state);
      expect(recoveredSnap.resources["svc1"].failureReason).toBeUndefined();

      expect(["completed", "ready"]).toContain(recoveredSnap.resources["dep1"].state);
      expect(recoveredSnap.resources["dep1"].failureReason).toBeUndefined();

      // Check recovery events were emitted
      expect(recoveredSnap.events.some(e => e.type === "CASCADING_RECOVERY" && e.resourceId === "pod1")).toBe(true);
      expect(recoveredSnap.events.some(e => e.type === "CASCADING_RECOVERY" && e.resourceId === "svc1")).toBe(true);
    });

    it("should degrade backend when its database dependency crashes", () => {
      const project: CloudProject = {
        id: "db-dep-proj",
        name: "DB Dependency Test",
        resources: [
          { id: "fe", name: "FE", type: "frontend", configuration: { name: "frontend", framework: "react" } },
          { id: "bk", name: "BK", type: "backend", configuration: { name: "backend", runtime: "node" } },
          { id: "db", name: "DB", type: "sql_database", configuration: { name: "database", type: "Postgres" } }
        ],
        connections: [
          { id: "c1", source: "fe", target: "bk", type: "routes_to" },
          { id: "c2", source: "bk", target: "db", type: "uses" }
        ]
      };

      const engine = new SimulationEngine(project);
      for (let i = 0; i < 4; i++) engine.step();

      expect(["completed", "ready", "running"]).toContain(engine.getSnapshot().resources["bk"].state);

      // Crash database
      engine.injectFailure("db", "Disk full");
      const snap = engine.getSnapshot();
      expect(snap.resources["db"].isFailed).toBe(true);
      expect(snap.resources["bk"].state).toBe("degraded");
      expect(snap.resources["bk"].failureReason).toContain("database");

      // Revive database
      engine.recoverResource("db");
      const revSnap = engine.getSnapshot();
      expect(["completed", "ready"]).toContain(revSnap.resources["bk"].state);
    });
  });

  describe("Node Property Sync & Cache/Multi-Dependency Modeling", () => {
    it("should inherit Load Balancer configuration.algorithm when config.routingAlgorithm is omitted", () => {
      const project = createValidHaProject();
      const lb = project.resources.find(r => r.id === "lb1")!;
      lb.configuration.algorithm = "least_connections";

      const engine = new SimulationEngine(project);
      expect(engine.getConfig().routingAlgorithm).toBe("least_connections");
    });

    it("should respect Deployment/Pod replicas property in fixed capacity mode", () => {
      const project: CloudProject = {
        id: "k8s-rep-proj",
        name: "Deployment Replicas Test",
        resources: [
          { id: "svc1", name: "Svc", type: "service", configuration: { name: "svc", port: 80, targetPort: 8080 } },
          { id: "pod1", name: "Pod", type: "pod", configuration: { name: "app-pod", replicas: 1 } },
          { id: "dep1", name: "Dep", type: "deployment", configuration: { name: "app-dep", replicas: 3, image: "app:v1" } }
        ],
        connections: [
          { id: "c1", source: "svc1", target: "pod1", type: "routes_to" },
          { id: "c2", source: "dep1", target: "pod1", type: "manages" }
        ]
      };

      const engine = new SimulationEngine(project, {
        totalRequests: 6,
        requestIntervalTicks: 1,
        processingTicksPerRequest: 2,
        autoscaling: {
          enabled: false,
          minReplicas: 2,
          initialReplicas: 2,
          maxReplicas: 5,
          scaleOutThreshold: 80,
          scaleInThreshold: 30,
          scaleOutCooldown: 3,
          scaleInCooldown: 5,
          modeledCapacityPerReplica: 3,
          scaleOutIncrement: 1,
          scaleInDecrement: 1,
          startupDelayTicks: 1
        }
      });

      const snapInit = engine.getSnapshot();
      const replicas = Object.values(snapInit.virtualReplicas || {});
      expect(replicas.length).toBe(3);

      for (let i = 0; i < 12; i++) engine.step();
      const snapEnd = engine.getSnapshot();
      // Round robin across 3 pod replicas should send 2 requests to each replica
      const handledCounts = Object.values(snapEnd.virtualReplicas || {}).map(r => r.handledRequests);
      expect(handledCounts).toEqual([2, 2, 2]);
    });

    it("should model Cache Hit vs Cache Miss when backend uses both Cache and SQL Database", () => {
      const project: CloudProject = {
        id: "cache-db-proj",
        name: "Cache + DB Test",
        resources: [
          { id: "fe", name: "FE", type: "frontend", configuration: { name: "fe", framework: "react" } },
          { id: "bk", name: "BK", type: "backend", configuration: { name: "bk", runtime: "node" } },
          { id: "cache1", name: "Cache", type: "cache", configuration: { name: "redis", engine: "redis" } },
          { id: "db1", name: "DB", type: "sql_database", configuration: { name: "postgres", type: "Postgres", storage: "10GB" } }
        ],
        connections: [
          { id: "c1", source: "fe", target: "bk", type: "routes_to" },
          { id: "c2", source: "bk", target: "cache1", type: "uses" },
          { id: "c3", source: "bk", target: "db1", type: "uses" }
        ]
      };

      const engine = new SimulationEngine(project, {
        totalRequests: 4,
        requestIntervalTicks: 1,
        processingTicksPerRequest: 3
      });

      for (let i = 0; i < 12; i++) engine.step();

      const snap = engine.getSnapshot();
      expect(snap.events.some(e => e.type === "CACHE_HIT")).toBe(true);
      expect(snap.events.some(e => e.type === "CACHE_MISS")).toBe(true);
      expect(snap.events.some(e => e.type === "DATABASE_OPERATION_COMPLETED")).toBe(true);
      expect(snap.events.some(e => e.type === "CACHE_OPERATION_COMPLETED")).toBe(true);
    });

    it("should enforce topological boot order before routing requests to pending downstream nodes", () => {
      const project: CloudProject = {
        id: "boot-order-proj",
        name: "3-Stage Boot Order Test",
        resources: [
          { id: "img1", name: "Image", type: "image", configuration: { name: "app-img", tag: "v1" } },
          { id: "cnt1", name: "Container", type: "container", configuration: { name: "app-cnt", image: "app-img:v1", port: 8080 } },
          { id: "pod1", name: "Pod", type: "pod", configuration: { name: "app-pod", replicas: 1 } },
          { id: "svc1", name: "Service", type: "service", configuration: { name: "app-svc", port: 80, targetPort: 8080 } }
        ],
        connections: [
          { id: "c1", source: "img1", target: "cnt1", type: "dependency" },
          { id: "c2", source: "cnt1", target: "pod1", type: "dependency" },
          { id: "c3", source: "svc1", target: "pod1", type: "routes_to" }
        ]
      };

      const engine = new SimulationEngine(project, { totalRequests: 3, requestIntervalTicks: 1 });

      // Stage 1 (ticks 1-2), Stage 2 (ticks 3-4), Stage 3 (ticks 5-6)
      for (let t = 1; t <= 5; t++) {
        const s = engine.step();
        expect(s.requests.length).toBe(0); // Pod not ready yet!
      }
      expect(engine.getSnapshot().events.some(e => e.type === "BOOT_STAGE_WAIT")).toBe(true);

      // Tick 6 finishes Stage 3 (Pod ready) and begins routing REQ-001
      const s6 = engine.step();
      expect(s6.currentStageIndex).toBe(3);
      expect(s6.requests.length).toBe(1);
    });
  });

  describe("SimulationStore Config Isolation & Custom Workload Controls", () => {
    it("should reset simulation config cleanly when switching from Scenario F to Scenario C", () => {
      const scenarioF = DEMO_SCENARIOS.find(s => s.id === "scenario-f")!;
      const scenarioC = DEMO_SCENARIOS.find(s => s.id === "scenario-c")!;

      const store = useSimulationStore.getState();
      store.initSimulation(scenarioF.project, scenarioF.simulationConfig, true);

      let snap = useSimulationStore.getState().snapshot!;
      expect(snap.config.autoscaling.enabled).toBe(true);
      expect(snap.config.totalRequests).toBe(24);

      // Switch to Scenario C (which has no simulationConfig overrides)
      store.initSimulation(scenarioC.project, scenarioC.simulationConfig, true);
      snap = useSimulationStore.getState().snapshot!;
      expect(snap.config.autoscaling.enabled).toBe(false);
      expect(snap.config.totalRequests).toBe(8);
    });

    it("should apply custom workload configuration updates via setSimulationConfig", () => {
      const project = createValidHaProject();
      const store = useSimulationStore.getState();
      store.initSimulation(project, undefined, true);

      store.setSimulationConfig({
        totalRequests: 25,
        requestIntervalTicks: 1,
        processingTicksPerRequest: 5,
        respectBootOrder: false
      });

      const snap = useSimulationStore.getState().snapshot!;
      expect(snap.config.totalRequests).toBe(25);
      expect(snap.config.requestIntervalTicks).toBe(1);
      expect(snap.config.processingTicksPerRequest).toBe(5);
      expect(snap.config.respectBootOrder).toBe(false);
    });

    it("should support full end-to-end custom workflow lifecycle across WorkflowStore and SimulationStore", () => {
      const wfStore = useWorkflowStore.getState();
      const simStore = useSimulationStore.getState();

      // 1. Load Scenario B and verify live validation passes cleanly
      const scenarioB = DEMO_SCENARIOS.find(s => s.id === "scenario-b")!;
      wfStore.loadDemoScenario(scenarioB.project, scenarioB.positions);
      expect(useWorkflowStore.getState().validationResult?.valid).toBe(true);

      // 2. Clear canvas cleanly
      wfStore.clearProject();
      expect(useWorkflowStore.getState().project.resources.length).toBe(0);

      // 3. Build a custom workflow and sync Load Balancer algorithm from Properties Panel
      const customProj = createValidHaProject();
      wfStore.loadDemoScenario(customProj, {});
      wfStore.updateResource("lb1", { name: "Ingress-LB", algorithm: "least_connections" });
      simStore.initSimulation(useWorkflowStore.getState().project, undefined, true);
      expect(useSimulationStore.getState().snapshot?.config.routingAlgorithm).toBe("least_connections");

      // 4. Apply High-Load Preset via store and verify scale-out triggers on custom workflow
      simStore.setSimulationConfig({
        totalRequests: 24,
        requestIntervalTicks: 1,
        processingTicksPerRequest: 4
      });
      simStore.setAutoscalingConfig({
        enabled: true,
        minReplicas: 2,
        initialReplicas: 2,
        maxReplicas: 5,
        scaleOutThreshold: 70,
        scaleInThreshold: 25,
        scaleOutCooldown: 2,
        scaleInCooldown: 3,
        modeledCapacityPerReplica: 2,
        startupDelayTicks: 0
      });

      for (let i = 0; i < 8; i++) {
        simStore.step();
      }
      const snap = useSimulationStore.getState().snapshot!;
      expect(snap.autoscaling?.scaleOutCount).toBeGreaterThan(0);
      expect(snap.autoscaling?.currentTotalReplicas).toBeGreaterThan(2);

      // 5. Clear canvas and reset simulation config back to defaults
      wfStore.clearProject();
      simStore.initSimulation(useWorkflowStore.getState().project, undefined, true);
      expect(useSimulationStore.getState().snapshot?.config.autoscaling.enabled).toBe(false);
      expect(useSimulationStore.getState().snapshot?.config.totalRequests).toBe(8);
    });
  });
});
