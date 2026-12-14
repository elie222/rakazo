using Autobots.Data.Entities;
using Microsoft.EntityFrameworkCore;

namespace Autobots.Data.Persistence;

public sealed class LeaseLostException(string key) : Exception($"Lost the lease on {key}.")
{
    public string Key { get; } = key;
}

/// <summary>Stores leases in Postgres. Every call locks the lease row, so two processes cannot both take it.</summary>
public sealed class LeaseStore(AutobotsDbContext db)
{
    /// <summary>Returns the fence of the new lease, or null when another process holds it.</summary>
    public async Task<long?> TakeAsync(string key, TimeSpan ttl, CancellationToken cancellationToken = default)
    {
        await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        var (lease, now) = await LockAsync(key, cancellationToken);
        if (!LeaseRules.CanTake(lease, now))
        {
            return null;
        }

        var fence = await db.Database.SqlQuery<long>($"SELECT nextval('leases_fence_seq') AS \"Value\"")
            .SingleAsync(cancellationToken);
        LeaseRules.Take(lease, fence, now, ttl);
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return fence;
    }

    public async Task<bool> RenewAsync(string key, long fence, TimeSpan ttl, CancellationToken cancellationToken = default)
    {
        await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        var (lease, now) = await LockAsync(key, cancellationToken);
        var renewed = LeaseRules.Renew(lease, fence, now, ttl);
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return renewed;
    }

    public async Task ReleaseAsync(string key, long fence, CancellationToken cancellationToken = default)
    {
        await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        var (lease, now) = await LockAsync(key, cancellationToken);
        LeaseRules.Release(lease, fence, now);
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
    }

    /// <summary>
    /// Locks the lease row until the current transaction ends, so no process takes it before the
    /// caller's writes commit. Call it inside the transaction that does the guarded write.
    /// </summary>
    public async Task AssertHeldAsync(string key, long fence, CancellationToken cancellationToken = default)
    {
        var (lease, now) = await LockAsync(key, cancellationToken);
        if (!LeaseRules.IsHeld(lease, fence, now))
        {
            throw new LeaseLostException(key);
        }
    }

    private async Task<(Lease Lease, DateTimeOffset Now)> LockAsync(string key, CancellationToken cancellationToken)
    {
        await db.Database.ExecuteSqlAsync(
            $"INSERT INTO leases (key, fence, expires_at) VALUES ({key}, 0, to_timestamp(0)) ON CONFLICT (key) DO NOTHING",
            cancellationToken);
        var now = await db.Database.SqlQuery<DateTimeOffset>($"SELECT clock_timestamp() AS \"Value\"")
            .SingleAsync(cancellationToken);
        var lease = await db.Leases.FromSql($"SELECT * FROM leases WHERE key = {key} FOR UPDATE")
            .AsTracking()
            .SingleAsync(cancellationToken);
        await db.Entry(lease).ReloadAsync(cancellationToken);
        return (lease, now);
    }
}
