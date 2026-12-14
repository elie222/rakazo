using Autobots.Data.Entities;
using Microsoft.EntityFrameworkCore;

namespace Autobots.Data.Persistence;

public sealed class AutobotsDbContext(DbContextOptions<AutobotsDbContext> options) : DbContext(options)
{
    public DbSet<Account> Accounts => Set<Account>();
    public DbSet<Space> Spaces => Set<Space>();
    public DbSet<SpaceMember> SpaceMembers => Set<SpaceMember>();
    public DbSet<ModelConnection> ModelConnections => Set<ModelConnection>();
    public DbSet<Bot> Bots => Set<Bot>();
    public DbSet<BotSecret> BotSecrets => Set<BotSecret>();
    public DbSet<Skill> Skills => Set<Skill>();
    public DbSet<BotSkill> BotSkills => Set<BotSkill>();
    public DbSet<MemoryEntry> MemoryEntries => Set<MemoryEntry>();
    public DbSet<Integration> Integrations => Set<Integration>();
    public DbSet<BotIntegration> BotIntegrations => Set<BotIntegration>();
    public DbSet<Page> Pages => Set<Page>();
    public DbSet<PageVersion> PageVersions => Set<PageVersion>();
    public DbSet<ChatThread> Threads => Set<ChatThread>();
    public DbSet<Message> Messages => Set<Message>();
    public DbSet<Attachment> Attachments => Set<Attachment>();
    public DbSet<Run> Runs => Set<Run>();
    public DbSet<Approval> Approvals => Set<Approval>();
    public DbSet<Routine> Routines => Set<Routine>();
    public DbSet<Computer> Computers => Set<Computer>();
    public DbSet<Screen> Screens => Set<Screen>();
    public DbSet<BackupJob> BackupJobs => Set<BackupJob>();
    public DbSet<Experiment> Experiments => Set<Experiment>();
    public DbSet<Lease> Leases => Set<Lease>();

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.HasSequence<long>("leases_fence_seq");

        modelBuilder.Entity<Account>().HasIndex(a => a.Email).IsUnique();

        modelBuilder.Entity<SpaceMember>(e =>
        {
            e.HasKey(m => new { m.SpaceId, m.AccountId });
            e.HasOne<Space>().WithMany().HasForeignKey(m => m.SpaceId).OnDelete(DeleteBehavior.Cascade);
            e.HasOne<Account>().WithMany().HasForeignKey(m => m.AccountId).OnDelete(DeleteBehavior.Cascade);
        });

        modelBuilder.Entity<ModelConnection>().HasOne<Space>().WithMany().HasForeignKey(c => c.SpaceId).OnDelete(DeleteBehavior.Cascade);

        modelBuilder.Entity<Bot>(e =>
        {
            e.HasOne<Space>().WithMany().HasForeignKey(b => b.SpaceId).OnDelete(DeleteBehavior.Cascade);
            e.HasOne<ModelConnection>().WithMany().HasForeignKey(b => b.ModelConnectionId).OnDelete(DeleteBehavior.SetNull);
            e.HasOne<Computer>().WithMany().HasForeignKey(b => b.ComputerId).OnDelete(DeleteBehavior.SetNull);
            e.HasIndex(b => new { b.SpaceId, b.Name });
        });

        modelBuilder.Entity<BotSecret>(e =>
        {
            e.HasOne<Bot>().WithMany().HasForeignKey(s => s.BotId).OnDelete(DeleteBehavior.Cascade);
            e.HasIndex(s => new { s.BotId, s.Name }).IsUnique();
        });

        modelBuilder.Entity<Skill>(e =>
        {
            e.HasOne<Space>().WithMany().HasForeignKey(s => s.SpaceId).OnDelete(DeleteBehavior.Cascade);
            e.Property(s => s.Files).HasJsonColumn();
        });

        modelBuilder.Entity<BotSkill>(e =>
        {
            e.HasKey(s => new { s.BotId, s.SkillId });
            e.HasOne<Bot>().WithMany().HasForeignKey(s => s.BotId).OnDelete(DeleteBehavior.Cascade);
            e.HasOne<Skill>().WithMany().HasForeignKey(s => s.SkillId).OnDelete(DeleteBehavior.Cascade);
        });

        modelBuilder.Entity<MemoryEntry>(e =>
        {
            e.HasOne<Space>().WithMany().HasForeignKey(m => m.SpaceId).OnDelete(DeleteBehavior.Cascade);
            e.HasOne<Bot>().WithMany().HasForeignKey(m => m.BotId).OnDelete(DeleteBehavior.Cascade);
            e.HasIndex(m => new { m.SpaceId, m.BotId });
        });

        modelBuilder.Entity<Integration>().HasOne<Space>().WithMany().HasForeignKey(i => i.SpaceId).OnDelete(DeleteBehavior.Cascade);

        modelBuilder.Entity<BotIntegration>(e =>
        {
            e.HasKey(i => new { i.BotId, i.IntegrationId });
            e.HasOne<Bot>().WithMany().HasForeignKey(i => i.BotId).OnDelete(DeleteBehavior.Cascade);
            e.HasOne<Integration>().WithMany().HasForeignKey(i => i.IntegrationId).OnDelete(DeleteBehavior.Cascade);
        });

        modelBuilder.Entity<Page>(e =>
        {
            e.HasOne<Space>().WithMany().HasForeignKey(p => p.SpaceId).OnDelete(DeleteBehavior.Cascade);
            e.HasOne<Bot>().WithMany().HasForeignKey(p => p.BotId).OnDelete(DeleteBehavior.SetNull);
            e.HasIndex(p => p.ShareToken).IsUnique();
        });

        modelBuilder.Entity<PageVersion>(e =>
        {
            e.HasOne<Page>().WithMany().HasForeignKey(v => v.PageId).OnDelete(DeleteBehavior.Cascade);
            e.HasIndex(v => new { v.PageId, v.Version }).IsUnique();
        });

        modelBuilder.Entity<ChatThread>(e =>
        {
            e.ToTable("threads");
            e.HasOne<Space>().WithMany().HasForeignKey(t => t.SpaceId).OnDelete(DeleteBehavior.Cascade);
            e.HasOne<Bot>().WithMany().HasForeignKey(t => t.BotId).OnDelete(DeleteBehavior.Cascade);
            e.HasOne<Account>().WithMany().HasForeignKey(t => t.AccountId).OnDelete(DeleteBehavior.Cascade);
            e.HasIndex(t => new { t.SpaceId, t.AccountId });
        });

        modelBuilder.Entity<Message>(e =>
        {
            e.HasOne<ChatThread>().WithMany().HasForeignKey(m => m.ThreadId).OnDelete(DeleteBehavior.Cascade);
            e.Property(m => m.Blocks).HasJsonColumn();
            e.HasIndex(m => new { m.ThreadId, m.Seq }).IsUnique();
            e.HasIndex(m => new { m.ThreadId, m.ClientNonce }).IsUnique();
            e.HasIndex(m => m.RunId);
        });

        modelBuilder.Entity<Attachment>(e =>
        {
            e.HasOne<Space>().WithMany().HasForeignKey(a => a.SpaceId).OnDelete(DeleteBehavior.Cascade);
            e.HasOne<Message>().WithMany().HasForeignKey(a => a.MessageId).OnDelete(DeleteBehavior.Cascade);
        });

        modelBuilder.Entity<Run>(e =>
        {
            e.HasOne<Space>().WithMany().HasForeignKey(r => r.SpaceId).OnDelete(DeleteBehavior.Cascade);
            e.HasOne<Bot>().WithMany().HasForeignKey(r => r.BotId).OnDelete(DeleteBehavior.Cascade);
            e.HasOne<ChatThread>().WithMany().HasForeignKey(r => r.ThreadId).OnDelete(DeleteBehavior.Cascade);
            e.HasOne<Routine>().WithMany().HasForeignKey(r => r.RoutineId).OnDelete(DeleteBehavior.SetNull);
            e.HasIndex(r => new { r.SpaceId, r.ClientNonce }).IsUnique();
            e.HasIndex(r => new { r.Status, r.WakeAt });
            e.HasIndex(r => new { r.Status, r.LeaseExpiresAt });
            e.HasIndex(r => new { r.ThreadId, r.Status, r.CreatedAt });
        });

        modelBuilder.Entity<Approval>(e =>
        {
            e.HasOne<Space>().WithMany().HasForeignKey(a => a.SpaceId).OnDelete(DeleteBehavior.Cascade);
            e.HasOne<Run>().WithMany().HasForeignKey(a => a.RunId).OnDelete(DeleteBehavior.Cascade);
            e.Property(a => a.Arguments).HasJsonColumn();
            e.HasIndex(a => new { a.Status, a.CreatedAt });
        });

        modelBuilder.Entity<Routine>(e =>
        {
            e.HasOne<Space>().WithMany().HasForeignKey(r => r.SpaceId).OnDelete(DeleteBehavior.Cascade);
            e.HasOne<Bot>().WithMany().HasForeignKey(r => r.BotId).OnDelete(DeleteBehavior.Cascade);
            e.HasIndex(r => r.NextRunAt);
        });

        modelBuilder.Entity<Computer>().HasOne<Space>().WithMany().HasForeignKey(c => c.SpaceId).OnDelete(DeleteBehavior.Cascade);

        modelBuilder.Entity<Screen>().HasOne<Computer>().WithMany().HasForeignKey(s => s.ComputerId).OnDelete(DeleteBehavior.Cascade);

        modelBuilder.Entity<BackupJob>().HasOne<Space>().WithMany().HasForeignKey(j => j.SpaceId).OnDelete(DeleteBehavior.Cascade);

        modelBuilder.Entity<Experiment>(e =>
        {
            e.HasKey(x => x.Key);
            e.Property(x => x.Variants).HasJsonColumn();
        });

        modelBuilder.Entity<Lease>().HasKey(l => l.Key);
    }
}
