using Autobots.Data.Entities;

namespace Autobots.Data.Persistence;

/// <summary>
/// The rules of a lease, apart from storage. <see cref="LeaseStore"/> applies them under a row lock,
/// so the same rules hold in the database and in tests. A fence only grows: a holder that lost its
/// lease cannot write with its old fence once a newer holder exists.
/// </summary>
public static class LeaseRules
{
    /// <summary>A lease can be taken when nobody holds it or the holder's time ran out.</summary>
    public static bool CanTake(Lease lease, DateTimeOffset now) => lease.ExpiresAt <= now;

    public static void Take(Lease lease, long fence, DateTimeOffset now, TimeSpan ttl)
    {
        if (!CanTake(lease, now))
        {
            throw new InvalidOperationException($"Lease {lease.Key} is held until {lease.ExpiresAt:O}.");
        }

        if (fence <= lease.Fence)
        {
            throw new InvalidOperationException($"Fence {fence} is not above {lease.Fence}.");
        }

        lease.Fence = fence;
        lease.ExpiresAt = now + ttl;
    }

    /// <summary>The holder with this fence still owns the lease and it has not run out.</summary>
    public static bool IsHeld(Lease lease, long fence, DateTimeOffset now) => lease.Fence == fence && lease.ExpiresAt > now;

    /// <summary>Extends the lease for the holder. Returns false when it was lost.</summary>
    public static bool Renew(Lease lease, long fence, DateTimeOffset now, TimeSpan ttl)
    {
        if (!IsHeld(lease, fence, now))
        {
            return false;
        }

        lease.ExpiresAt = now + ttl;
        return true;
    }

    /// <summary>Ends the lease at once so the next holder can start. Only the holder can do it.</summary>
    public static bool Release(Lease lease, long fence, DateTimeOffset now)
    {
        if (lease.Fence != fence)
        {
            return false;
        }

        lease.ExpiresAt = now;
        return true;
    }
}
