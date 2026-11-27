// Generic synthetic configuration; no live project, account, key or recipient.
export function fixture(now = Date.now()) {
  const production = {
    environment: "production",
    projectRef: "pppppppppppppppppppp",
    cfAccount: "a".repeat(32),
    kvNamespace: "b".repeat(32),
    r2Bucket: "synthetic-sites-production",
    b2BucketId: "prod123",
    b2Name: "synthetic-backup-production",
    prefix: "production/",
    repository: "example/backup-production",
    recipientReference: "synthetic-production-recipient",
  };
  const staging = {
    environment: "staging",
    projectRef: "ssssssssssssssssssss",
    cfAccount: "a".repeat(32),
    kvNamespace: "c".repeat(32),
    r2Bucket: "synthetic-sites-staging",
    b2BucketId: "stg123",
    b2Name: "synthetic-backup-staging",
    prefix: "staging/",
    repository: "example/backup-staging",
    recipientReference: "synthetic-staging-recipient",
  };
  const reader = (resource, issuerId) => ({
    environment: "production",
    resource,
    issuerId,
    readOnly: true,
  });
  const observed = {
    ...production,
    dispatchRepository: production.repository,
    recipientRecoveryVerified: true,
    stagingCredentialIds: {
      database: "staging-db",
      storage: "staging-storage",
      sites: "staging-sites",
      reader: "staging-reader",
      writer: "staging-writer",
    },
    credentials: {
      database: reader(production.projectRef, "production-db"),
      storage: reader(production.projectRef, "production-storage"),
      sites: reader(production.r2Bucket, "production-sites"),
      destinationReader: {
        environment: "production",
        issuerId: "production-reader",
        bucketId: production.b2BucketId,
        prefix: "production/",
        read: true,
        write: false,
      },
      destinationWriter: {
        environment: "production",
        issuerId: "production-writer",
        bucketId: production.b2BucketId,
        prefix: "production/",
        write: true,
        read: false,
        delete: false,
      },
    },
    databaseRights: {
      transactionReadOnly: true,
      applicationWriteGrants: 0,
      unsafeDefiners: 0,
      nativePublicCapabilities: 0,
    },
  };
  const observedAt = new Date(now).toISOString(),
    quota = {
      b2: {
        verified: true,
        observedAt,
        storageCapUSD: 0,
        downloadCapUSD: 0,
        remaining: { classB: 1000, classC: 1000 },
        planned: { classB: 1000, classC: 1000 },
      },
      supabase: { verified: true, observedAt },
      github: {
        verified: true,
        observedAt,
        visibility: "public",
        runner: "ubuntu-24.04",
        artifacts: false,
        cache: false,
      },
      cloudflare: {
        verified: true,
        observedAt,
        remaining: {
          r2ClassA: 1000,
          r2ClassB: 1000,
          kvReads: 1000,
          workerRequests: 1000,
          kvLists: 1000,
          workerCpuMs: 1000,
        },
        planned: {
          r2ClassA: 10,
          r2ClassB: 10,
          kvReads: 10,
          workerRequests: 10,
          kvLists: 10,
          workerCpuMs: 10,
        },
      },
      storedBytes: 1000,
      newCiphertextBytes: 10000,
      retentionGrowthBytes: 10000,
      plannedRestoreBytes: 10000,
      plannedReadbackBytes: 10000,
      downloadRemainingBytes: 100000,
      captureReadBytes: 10000,
      supabaseEgressRemainingBytes: 100000,
    };
  return { anchors: { production, staging }, observed, quota };
}
